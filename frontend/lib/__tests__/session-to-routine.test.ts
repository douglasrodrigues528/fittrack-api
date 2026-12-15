import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { createDraftStore, type StorageLike } from '../draft-store';
import {
  LOAD_SESSION_ERROR,
  MAX_CONVERTED_SESSIONS,
  createRoutineSourceStores,
  draftFromCompletedSession,
  historyPathAfterFinish,
  isConvertibleSession,
  offerSessionId,
  parseRoutineSource,
  parseSessionIdParam,
  pendingReview,
  prepareRoutineFromSession,
  recordFinishedSession,
  recordSavedConversion,
  sourceForDraft,
  suggestedRoutineTitle,
  type CompletedSessionView,
  type WorkoutQuotaView,
} from '../session-to-routine';
import { draftFromWorkout, toPayload, validateForSave, type WorkoutDraft } from '../workout-draft';

class MemoryStorage implements StorageLike {
  data = new Map<string, string>();
  getItem(key: string) {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.data.set(key, value);
  }
  removeItem(key: string) {
    this.data.delete(key);
  }
}

const counter = (prefix = 'u') => {
  let n = 0;
  return () => `${prefix}-${++n}`;
};

const SESSION_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_ID = '99999999-8888-4777-8666-555555555555';
const dayMonth = () => '15/12';

function freeSession(overrides: Partial<CompletedSessionView> = {}): CompletedSessionView {
  return {
    id: SESSION_ID,
    status: 'completed',
    origin: 'free',
    title: 'Treino livre',
    startedAt: '2026-12-15T12:00:00.000Z',
    exercises: [
      {
        exerciseId: 'Barbell_Squat',
        name: 'Agachamento',
        sets: [
          { type: 'warmup', weight: 20, reps: 12 },
          { type: 'normal', weight: 60, reps: 10 },
          { type: 'failure', weight: 60, reps: 7 },
          { type: 'drop', weight: 40, reps: 8 },
        ],
      },
      { exerciseId: null, name: 'Prancha (manual)', sets: [{ type: 'normal', weight: 0, reps: 1 }] },
      { exerciseId: 'Barbell_Squat', name: 'Agachamento', sets: [{ type: 'normal', weight: 50, reps: 12 }] },
      { exerciseId: 'Burpee', name: 'Burpee', sets: [{ type: 'warmup', weight: 0, reps: 10 }, { type: 'drop', weight: 0, reps: 5 }] },
    ],
    ...overrides,
  };
}

/** Um "aparelho": rascunho e metadados sobre o mesmo storage (como o localStorage). */
function device(storage = new MemoryStorage()) {
  return {
    storage,
    drafts: createDraftStore({ storage, getUserKey: () => 'user-1', makeUid: counter('d') }),
    stores: createRoutineSourceStores(storage, () => 'user-1'),
  };
}

const FREE_QUOTA: WorkoutQuotaView = { used: 2, limit: 7, remaining: 5 };
const FULL_QUOTA: WorkoutQuotaView = { used: 7, limit: 7, remaining: 0 };

/**
 * Ação real usada pelo cartão do histórico; o teste só injeta a "API" (somente leitura) e as
 * respostas. Por padrão o cartão está visível: o treino foi finalizado como livre neste aparelho.
 */
function prepare(
  target: ReturnType<typeof device>,
  options: {
    session?: CompletedSessionView | Error;
    quota?: WorkoutQuotaView | Error;
    answers?: boolean[];
    sessionId?: string;
    /** false = nenhum treino livre finalizado registrado (ex.: URL montada à mão). */
    finished?: boolean;
  } = {},
) {
  if (options.finished !== false) {
    target.stores.finishedFree.set(parseSessionIdParam(options.sessionId ?? SESSION_ID));
  }
  const calls: string[] = [];
  const questions: string[] = [];
  const answers = [...(options.answers ?? [])];
  const session = options.session ?? freeSession();
  const quota = options.quota ?? FREE_QUOTA;
  const result = prepareRoutineFromSession({
    sessionId: options.sessionId ?? SESSION_ID,
    fetchSession: async (id) => {
      calls.push(`GET /sessions/${id}`);
      if (session instanceof Error) throw session;
      return structuredClone(session);
    },
    fetchQuota: async () => {
      calls.push('GET /workouts/quota');
      if (quota instanceof Error) throw quota;
      return quota;
    },
    drafts: target.drafts,
    stores: target.stores,
    confirm: (message) => {
      questions.push(message);
      return answers.shift() ?? false;
    },
    makeUid: counter('r'),
    formatDate: dayMonth,
  });
  return { result, calls, questions };
}

describe('elegibilidade: só treino livre concluído', () => {
  it('treino livre concluído com exercícios: pode virar rotina', () => {
    assert.equal(isConvertibleSession(freeSession()), true);
  });

  it('treino iniciado por uma rotina: não oferece', () => {
    assert.equal(isConvertibleSession(freeSession({ origin: 'planned' })), false);
  });

  it('origem desconhecida (registro antigo sem origem): não é tratado como livre', () => {
    assert.equal(isConvertibleSession(freeSession({ origin: null })), false);
    assert.equal(isConvertibleSession(freeSession({ origin: undefined })), false);
  });

  it('em andamento, descartado ou sem exercícios: não', () => {
    assert.equal(isConvertibleSession(freeSession({ status: 'in_progress' })), false);
    assert.equal(isConvertibleSession(freeSession({ status: 'cancelled' })), false);
    assert.equal(isConvertibleSession(freeSession({ exercises: [] })), false);
  });

  it('o ID da URL só é aceito como UUID (ele entra no caminho da API)', () => {
    assert.equal(parseSessionIdParam(SESSION_ID.toUpperCase()), SESSION_ID);
    for (const value of ['../workouts', `${SESSION_ID}/x`, '', null, '1']) {
      assert.equal(parseSessionIdParam(value), null);
    }
  });
});

describe('cartão logo após finalizar (origem conhecida no fluxo de finalização)', () => {
  it('treino livre finalizado: o cartão aparece para ESTE treino', () => {
    const target = device();
    const path = recordFinishedSession(target.stores, SESSION_ID, 'free');
    assert.equal(path, `/history?concluido=1&converter=${SESSION_ID}`);
    const param = new URL(path, 'http://app.test').searchParams.get('converter');
    assert.equal(offerSessionId(param, target.stores.finishedFree.getSnapshot()), SESSION_ID);
  });

  it('treino de rotina finalizado: sem cartão (e apaga oferta anterior)', () => {
    const target = device();
    recordFinishedSession(target.stores, OTHER_ID, 'free');
    const path = recordFinishedSession(target.stores, SESSION_ID, 'planned');
    assert.equal(path, '/history?concluido=1');
    assert.equal(target.stores.finishedFree.getSnapshot(), null);
    assert.equal(offerSessionId(SESSION_ID, target.stores.finishedFree.getSnapshot()), null);
    assert.equal(offerSessionId(OTHER_ID, target.stores.finishedFree.getSnapshot()), null);
  });

  it('registro antigo / origem desconhecida: URL montada à mão não abre o cartão nem converte', async () => {
    const target = device();
    assert.equal(offerSessionId(SESSION_ID, null), null);
    assert.equal(offerSessionId(SESSION_ID, OTHER_ID), null);
    // Mesmo chamando a ação diretamente, sem o registro da finalização ela recusa sem ir à API.
    const { result, calls } = prepare(target, { finished: false });
    assert.deepEqual(await result, { status: 'not-eligible' });
    assert.deepEqual(calls, []);
    // E com o registro, a API dizendo origem desconhecida ou de rotina também recusa.
    for (const origin of [null, 'planned'] as const) {
      const recorded = prepare(device(), { session: freeSession({ origin }) });
      assert.deepEqual(await recorded.result, { status: 'not-eligible' });
    }
  });

  it('o cartão sobrevive a recarregar a página e some com "Agora não"', () => {
    const storage = new MemoryStorage();
    recordFinishedSession(device(storage).stores, SESSION_ID, 'free');
    const reloaded = device(storage);
    assert.equal(offerSessionId(SESSION_ID, reloaded.stores.finishedFree.getSnapshot()), SESSION_ID);
    reloaded.stores.finishedFree.clear(); // "Agora não"
    assert.equal(offerSessionId(SESSION_ID, reloaded.stores.finishedFree.getSnapshot()), null);
  });

  it('fluxo completo: finalizar livre → cartão → rascunho; o histórico não é duplicado nem alterado', async () => {
    const target = device();
    recordFinishedSession(target.stores, SESSION_ID, 'free');
    const stored = freeSession();
    const { result, calls } = prepare(target, { session: stored, finished: false });
    assert.deepEqual(await result, { status: 'ready', reused: false });
    // Só leituras: nenhum POST/PUT/DELETE de sessão (o treino continua único e intacto).
    assert.ok(calls.every((call) => call.startsWith('GET ')));
    assert.deepEqual(stored, freeSession());
    assert.equal(target.drafts.getSnapshot().exercises.length, 4);
    assert.equal(target.stores.finishedFree.getSnapshot(), null); // oferta atendida: o cartão some
  });

  it('o ID da finalização só é guardado se for UUID', () => {
    const target = device();
    assert.equal(recordFinishedSession(target.stores, '../workouts', 'free'), '/history?concluido=1');
    assert.equal(target.stores.finishedFree.getSnapshot(), null);
    assert.equal(historyPathAfterFinish(SESSION_ID, 'free'), `/history?concluido=1&converter=${SESSION_ID}`);
  });
});

describe('rascunho a partir do treino: metas, não registros', () => {
  const { draft, source } = draftFromCompletedSession(freeSession(), counter('r'), dayMonth);

  it('preserva a ordem e os exercícios repetidos', () => {
    assert.deepEqual(
      draft.exercises.map((exercise) => exercise.name),
      ['Agachamento', 'Prancha (manual)', 'Agachamento', 'Burpee'],
    );
  });

  it('só séries de trabalho viram metas: normal e falha entram; aquecimento e drop não', () => {
    assert.deepEqual(draft.exercises[0].sets, [
      { weight: 60, reps: 10 },
      { weight: 60, reps: 7 },
    ]);
    assert.deepEqual(draft.exercises[2].sets, [{ weight: 50, reps: 12 }]);
  });

  it('exercício só com aquecimento/drop: preservado, sem séries e marcado para revisão', () => {
    assert.equal(draft.exercises[3].name, 'Burpee');
    assert.deepEqual(draft.exercises[3].sets, []);
    assert.deepEqual(source.reviewUids, [draft.exercises[3].uid]);
    assert.deepEqual(pendingReview(source, draft).map((e) => e.name), ['Burpee']);
  });

  it('salvar exige configurar o exercício marcado (validação existente do formulário)', () => {
    assert.deepEqual(validateForSave(draft), ['Adicione pelo menos uma série em: Burpee.']);
    const configured: WorkoutDraft = {
      ...draft,
      exercises: draft.exercises.map((e, i) => (i === 3 ? { ...e, sets: [{ weight: 0, reps: 12 }] } : e)),
    };
    assert.deepEqual(validateForSave(configured), []);
    assert.deepEqual(pendingReview(source, configured), []);
  });

  it('rotina nova e comum: sem ID, sem dias, IDs do catálogo e exercícios digitados preservados', () => {
    assert.equal(draft.editingId, null);
    assert.deepEqual(draft.weekdays, []);
    assert.equal(draft.description, '');
    assert.equal(draft.exercises[0].exerciseId, 'Barbell_Squat');
    assert.equal('exerciseId' in draft.exercises[1], false);
    const payload = toPayload({ ...draft, exercises: draft.exercises.slice(0, 3) });
    assert.deepEqual(Object.keys(payload).sort(), ['description', 'exercises', 'title', 'weekdays']);
    assert.equal(payload.exercises.length, 3);
  });

  it('nome inicial: o título do treino; o genérico ganha a data', () => {
    assert.equal(draft.title, 'Treino livre de 15/12');
    assert.equal(suggestedRoutineTitle('  Pernas pesado ', '2026-12-15T12:00:00Z', dayMonth), 'Pernas pesado');
    assert.equal(suggestedRoutineTitle('treino', '2026-12-15T12:00:00Z', dayMonth), 'Treino livre de 15/12');
    assert.equal(suggestedRoutineTitle('', 'data inválida', () => ''), 'Treino livre');
    assert.equal(suggestedRoutineTitle('x'.repeat(300), '', dayMonth).length, 255);
  });

  it('o treino concluído não é alterado (entrada congelada)', () => {
    const session = freeSession();
    const frozen = structuredClone(session);
    const deepFreeze = (value: unknown): void => {
      if (value && typeof value === 'object') {
        Object.freeze(value);
        Object.values(value).forEach(deepFreeze);
      }
    };
    deepFreeze(session);
    draftFromCompletedSession(session, counter('r'), dayMonth);
    assert.deepEqual(session, frozen);
  });
});

describe('aviso de origem ligado ao rascunho', () => {
  it('vale só para a rotina nova que contém exercícios da conversão', () => {
    const { draft, source } = draftFromCompletedSession(freeSession(), counter('r'), dayMonth);
    assert.equal(sourceForDraft(source, draft), source);
    // Outro rascunho (sem nenhum dos exercícios), edição de rotina salva ou nada: sem aviso.
    assert.equal(sourceForDraft(source, { ...draft, exercises: [] }), null);
    assert.equal(sourceForDraft(source, { ...draft, editingId: 'w-1' }), null);
    assert.equal(sourceForDraft(null, draft), null);
  });

  it('metadados corrompidos no storage são ignorados', () => {
    assert.equal(parseRoutineSource({ sessionId: '../x', sessionTitle: 'a', sessionStartedAt: 'b', exerciseUids: ['r-1'] }), null);
    assert.equal(parseRoutineSource({ sessionId: SESSION_ID, sessionTitle: 'a', sessionStartedAt: 'b', exerciseUids: [] }), null);
    assert.deepEqual(
      parseRoutineSource({
        sessionId: SESSION_ID,
        sessionTitle: 'a',
        sessionStartedAt: 'b',
        exerciseUids: ['r-1', 7],
        reviewUids: ['r-1', 'desconhecido'],
      }),
      { sessionId: SESSION_ID, sessionTitle: 'a', sessionStartedAt: 'b', exerciseUids: ['r-1'], reviewUids: ['r-1'] },
    );
  });
});

describe('conversão pelo cartão', () => {
  it('lê o treino no servidor, monta o rascunho e guarda a origem; só rotas de leitura', async () => {
    const target = device();
    const { result, calls, questions } = prepare(target);
    assert.deepEqual(await result, { status: 'ready', reused: false });
    assert.deepEqual(calls, [`GET /sessions/${SESSION_ID}`, 'GET /workouts/quota']);
    assert.deepEqual(questions, []);
    const draft = target.drafts.getSnapshot();
    assert.equal(draft.title, 'Treino livre de 15/12');
    assert.equal(draft.exercises.length, 4);
    assert.equal(sourceForDraft(target.stores.sources.getSnapshot(), draft)?.sessionId, SESSION_ID);
  });

  it('API diz treino de rotina ou origem desconhecida: não monta nada', async () => {
    for (const origin of ['planned', null] as const) {
      const target = device();
      const { result } = prepare(target, { session: freeSession({ origin }) });
      assert.deepEqual(await result, { status: 'not-eligible' });
      assert.equal(target.drafts.getSnapshot().exercises.length, 0);
      assert.equal(target.stores.sources.getSnapshot(), null);
    }
  });

  it('ID inválido: nem consulta a API', async () => {
    const { result, calls } = prepare(device(), { sessionId: '../workouts', finished: false });
    assert.deepEqual(await result, { status: 'not-eligible' });
    assert.deepEqual(calls, []);
  });

  it('falha ao carregar o treino: mensagem e nada muda', async () => {
    const target = device();
    target.drafts.update((d) => ({ ...d, title: 'Rascunho anterior' }));
    const { result } = prepare(target, { session: new Error('offline') });
    assert.deepEqual(await result, { status: 'error', message: LOAD_SESSION_ERROR });
    assert.equal(target.drafts.getSnapshot().title, 'Rascunho anterior');
  });

  it('rascunho preservado após recarregar: outra instância lê rascunho e aviso', async () => {
    const storage = new MemoryStorage();
    await prepare(device(storage)).result;
    const reloaded = device(storage);
    const draft = reloaded.drafts.getSnapshot();
    assert.equal(draft.exercises.length, 4);
    const source = sourceForDraft(reloaded.stores.sources.getSnapshot(), draft);
    assert.equal(source?.sessionId, SESSION_ID);
    assert.deepEqual(pendingReview(source, draft).map((e) => e.name), ['Burpee']);
  });
});

describe('substituição de rascunho', () => {
  it('rascunho existente: pede confirmação; recusar mantém tudo como estava', async () => {
    const target = device();
    target.drafts.update((d) => ({ ...d, title: 'Costas (não salvo)' }));
    const before = target.drafts.getSnapshot();
    const { result, questions } = prepare(target, { answers: [false] });
    assert.deepEqual(await result, { status: 'cancelled' });
    assert.match(questions[0], /rascunho de rotina não salvo/);
    assert.equal(target.drafts.getSnapshot(), before);
    assert.equal(target.stores.sources.getSnapshot(), null);
  });

  it('edição de rotina salva em andamento: pergunta de outro jeito; aceitar substitui', async () => {
    const target = device();
    target.drafts.update(() => draftFromWorkout({ id: 'w-1', title: 'Peito', exercises: [] }, counter('w')));
    const { result, questions } = prepare(target, { answers: [true] });
    assert.deepEqual(await result, { status: 'ready', reused: false });
    assert.match(questions[0], /edição de rotina não salva/);
    assert.equal(target.drafts.getSnapshot().editingId, null);
  });
});

describe('conversão repetida do mesmo treino', () => {
  it('rascunho deste treino ainda pendente: reabre sem recriar e sem perguntar', async () => {
    const target = device();
    await prepare(target).result;
    target.drafts.update((d) => ({ ...d, title: 'Pernas (editado)' }));
    const { result, questions } = prepare(target);
    assert.deepEqual(await result, { status: 'ready', reused: true });
    assert.deepEqual(questions, []);
    assert.equal(target.drafts.getSnapshot().title, 'Pernas (editado)');
  });

  it('rotina já salva a partir deste treino (neste aparelho): pergunta antes de criar outra', async () => {
    const target = device();
    await prepare(target).result;
    recordSavedConversion(target.stores, target.drafts.getSnapshot()); // dashboard: salvou com sucesso
    target.drafts.clear();
    target.stores.sources.clear();

    const declined = prepare(target, { answers: [false] });
    assert.deepEqual(await declined.result, { status: 'cancelled' });
    assert.match(declined.questions[0], /já criou uma rotina a partir deste treino/);
    assert.equal(target.drafts.getSnapshot().exercises.length, 0);

    // Ex.: o cartão ainda aberto em outra aba.
    const accepted = prepare(target, { answers: [true] });
    assert.deepEqual(await accepted.result, { status: 'ready', reused: false });
  });

  it('outro treino não é afetado pelo registro; a lista é limitada', async () => {
    const target = device();
    await prepare(target).result;
    recordSavedConversion(target.stores, target.drafts.getSnapshot());
    target.drafts.clear();
    const other = prepare(target, { session: freeSession({ id: OTHER_ID }), sessionId: OTHER_ID });
    assert.deepEqual(await other.result, { status: 'ready', reused: false });
    assert.deepEqual(other.questions, []);
    assert.ok(MAX_CONVERTED_SESSIONS >= 10);
  });

  it('rotina salva de um rascunho que NÃO veio de treino: nada é registrado', () => {
    const target = device();
    target.drafts.update((d) => ({ ...d, title: 'Manual' }));
    recordSavedConversion(target.stores, target.drafts.getSnapshot());
    assert.deepEqual(target.stores.converted.getSnapshot(), []);
  });
});

describe('limite de sete rotinas', () => {
  it('sem vaga: avisa antes; recusar não muda nada', async () => {
    const target = device();
    const { result, questions } = prepare(target, { quota: FULL_QUOTA, answers: [false] });
    assert.deepEqual(await result, { status: 'cancelled' });
    assert.match(questions[0], /7 de 7 rotinas/);
    assert.equal(target.drafts.getSnapshot().exercises.length, 0);
  });

  it('sem vaga, mas o usuário quer guardar o rascunho: prepara (o dashboard e a API seguem bloqueando o salvar)', async () => {
    const target = device();
    const { result } = prepare(target, { quota: FULL_QUOTA, answers: [true] });
    assert.deepEqual(await result, { status: 'ready', reused: false });
    assert.equal(target.drafts.getSnapshot().exercises.length, 4);
  });

  it('cota indisponível: segue (o limite é garantido ao salvar)', async () => {
    const { result } = prepare(device(), { quota: new Error('offline') });
    assert.deepEqual(await result, { status: 'ready', reused: false });
  });
});

describe('falha ao criar a rotina', () => {
  it('sem confirmação da API nada é limpo: rascunho, aviso e registro intactos (inclusive após recarregar)', async () => {
    const storage = new MemoryStorage();
    const target = device(storage);
    await prepare(target).result;
    // O dashboard só chama recordSavedConversion + discardDraft depois do sucesso; numa falha, nenhum dos dois.
    const reloaded = device(storage);
    assert.equal(reloaded.drafts.getSnapshot().exercises.length, 4);
    assert.equal(reloaded.stores.sources.getSnapshot()?.sessionId, SESSION_ID);
    assert.deepEqual(reloaded.stores.converted.getSnapshot(), []);
  });

  it('sucesso: registra o treino; descartar limpa só os metadados temporários', async () => {
    const target = device();
    await prepare(target).result;
    recordSavedConversion(target.stores, target.drafts.getSnapshot());
    target.stores.sources.clear(); // discardDraft do dashboard
    target.drafts.clear();
    assert.deepEqual(target.stores.converted.getSnapshot(), [SESSION_ID]);
    assert.equal(target.stores.sources.getSnapshot(), null);
  });
});
