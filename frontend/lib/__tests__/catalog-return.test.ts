import { strict as assert } from 'node:assert';
import { beforeEach, describe, it } from 'node:test';
import {
  NAVIGATION_HOLD_MS,
  ROUTINE_RETURN_PATH,
  SESSION_RETURN_PATH,
  STAY_HOLD_MS,
  addExerciseToDraft,
  addExerciseToSession,
  catalogHrefForRoutine,
  catalogHrefForSession,
  contextMessage,
  createClickGuard,
  defaultTarget,
  handleAddClick,
  originAfterFreeStart,
  originParams,
  parseCatalogOrigin,
  performCatalogAdd,
  resolveOrigin,
  resolveTarget,
  returnPathAfterAdd,
  type CatalogOrigin,
  type CatalogTarget,
  type OriginOverride,
} from '../catalog-return';
import { createDraftStore, type StorageLike } from '../draft-store';
import { hasPendingSync, startEmptySession } from '../session';
// Os MESMOS stores e a mesma função de edição usados pela página (sem window, ficam em memória).
import { editLive, liveStore } from '../use-live-session';
import { addCatalogExercise, draftFromWorkout, emptyDraft, isDraftEmpty } from '../workout-draft';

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

const counter = (prefix = 'uid') => {
  let n = 0;
  return () => `${prefix}-${++n}`;
};

/** Uma "aba": store do rascunho sobre o mesmo storage (como o localStorage do navegador). */
function tab(storage: StorageLike) {
  return createDraftStore({ storage, getUserKey: () => 'u1', makeUid: counter('d') });
}

const params = (query: string) => new URLSearchParams(query);
const ROUTINE = { id: 'w-1', title: 'Peito', description: 'Força', exercises: [] };
const SQUAT = { id: 'ex-squat', name: 'Agachamento' };

type DraftTab = ReturnType<typeof tab>;

/*
 * As inclusões abaixo chamam as funções REAIS usadas pela página (`addExerciseToDraft`,
 * `addExerciseToSession`); o teste só injeta as dependências (store, confirmação, IDs).
 */
function addToDraft(store: DraftTab, origin: CatalogOrigin, liveLocalId: string | null, confirmDuplicate = () => true) {
  return addExerciseToDraft({
    store,
    origin,
    liveLocalId: () => liveLocalId,
    ref: SQUAT,
    makeUid: counter('x'),
    confirmDuplicate,
  });
}

/** Treino em andamento: `liveStore` + `editLive` reais, como na página. */
function addToSession(origin: CatalogOrigin, confirmDuplicate = () => true, draftEditingId: string | null = null) {
  return addExerciseToSession({
    getSession: () => liveStore.getSnapshot(),
    edit: editLive,
    origin,
    draftEditingId: () => draftEditingId,
    ref: SQUAT,
    makeUid: counter('s'),
    confirmDuplicate,
  });
}

function startLive() {
  const session = startEmptySession(counter('L'), '2026-12-15T10:00:00.000Z');
  liveStore.set(session);
  return session;
}

/**
 * Catálogo MONTADO, ligado como `ExercisesCatalog`: guarda só o que a página guarda em estado
 * (override da origem e escolha manual do seletor); a origem vem da busca ATUAL a cada clique.
 * `goTo` troca a URL sem remontar (como o Next 16 faz quando só a busca muda). A orquestração é a
 * real (`resolveOrigin`, `resolveTarget`, `handleAddClick`, adders); a renderização React não é
 * exercitada aqui (o projeto não tem infraestrutura de teste de componentes).
 */
function mountCatalog(draft: DraftTab, initialSearch: string) {
  let time = 0;
  const guard = createClickGuard(() => time);
  let search = initialSearch;
  let override: OriginOverride | null = null;
  let choice: { originKey: string; choice: CatalogTarget } | null = null;
  const navigations: string[] = [];

  const origin = () => {
    if (override && override.search !== search) override = null;
    return resolveOrigin(search, override);
  };
  const target = () => {
    const current = origin();
    const key = JSON.stringify(current);
    return resolveTarget({
      hasLiveSession: liveStore.getSnapshot() !== null,
      origin: current,
      choice: choice?.originKey === key ? choice.choice : null,
      draftIsEmpty: isDraftEmpty(draft.getSnapshot()),
    });
  };

  return {
    navigations,
    origin,
    target,
    goTo(nextSearch: string) {
      search = nextSearch;
    },
    advance(ms: number) {
      time += ms;
    },
    choose(next: CatalogTarget) {
      choice = { originKey: JSON.stringify(origin()), choice: next };
    },
    /** "Começar treino livre": override até o `router.replace` chegar (`replaceLands`). */
    startFree() {
      const session = startEmptySession(counter('F'), '2026-12-15T11:00:00.000Z');
      liveStore.set(session);
      const before = origin();
      const next = originAfterFreeStart(before, session.localId);
      let replaced: string | null = null;
      if (next !== before) {
        override = { search, origin: next };
        replaced = new URLSearchParams(originParams(next)).toString();
      }
      choice = { originKey: JSON.stringify(next), choice: 'session' };
      return { session, replaceLands: () => replaced !== null && (search = replaced) };
    },
    click(confirmDuplicate = () => true) {
      const current = origin();
      return handleAddClick({
        guard,
        origin: current,
        target: target(),
        add: (effective) =>
          effective === 'session'
            ? addToSession(current, confirmDuplicate, draft.getSnapshot().editingId)
            : addToDraft(draft, current, liveStore.getSnapshot()?.localId ?? null, confirmDuplicate),
        navigate: (path) => navigations.push(path),
      });
    },
  };
}

beforeEach(() => {
  liveStore.clear();
});

describe('origem do catálogo (URL)', () => {
  it('lê rotina, rotina com ID, treino com sessão e catálogo independente', () => {
    assert.deepEqual(parseCatalogOrigin(params('destino=rotina')), { kind: 'routine', routineId: null });
    assert.deepEqual(parseCatalogOrigin(params('destino=rotina&rotina=w-1')), { kind: 'routine', routineId: 'w-1' });
    assert.deepEqual(parseCatalogOrigin(params('destino=treino&sessao=L1')), { kind: 'session', sessionId: 'L1' });
    assert.deepEqual(parseCatalogOrigin(params('destino=treino')), { kind: 'session', sessionId: null });
    assert.deepEqual(parseCatalogOrigin(params('')), { kind: 'none' });
  });

  it('destino desconhecido ou malicioso vira catálogo independente (sem retorno)', () => {
    for (const value of ['https://evil.example', 'javascript:alert(1)', '/dashboard', 'ROTINA', '']) {
      assert.deepEqual(parseCatalogOrigin(params(`destino=${encodeURIComponent(value)}`)), { kind: 'none' });
    }
  });

  it('links de entrada: rotina nova, rotina em edição e treino', () => {
    assert.equal(catalogHrefForRoutine(null), '/exercises?destino=rotina');
    assert.equal(catalogHrefForRoutine('w-1'), '/exercises?destino=rotina&rotina=w-1');
    assert.equal(catalogHrefForSession('L1'), '/exercises?destino=treino&sessao=L1');
  });

  it('o contexto sobrevive à ida e volta pela URL (busca, filtros, evolução e botão Voltar)', () => {
    const origins: CatalogOrigin[] = [
      { kind: 'routine', routineId: null },
      { kind: 'routine', routineId: 'w 1/ç' },
      { kind: 'session', sessionId: 'L1' },
      { kind: 'none' },
    ];
    for (const origin of origins) {
      const url = new URLSearchParams([['q', 'supino'], ['page', '2'], ...originParams(origin)]);
      assert.deepEqual(parseCatalogOrigin(new URLSearchParams(url.toString())), origin);
    }
  });
});

describe('destino inicial do seletor', () => {
  it('rotina nova com treino em andamento: vai para a ROTINA (defeito corrigido)', () => {
    assert.equal(
      defaultTarget({ hasLiveSession: true, origin: { kind: 'routine', routineId: null }, draftIsEmpty: true }),
      'draft',
    );
  });

  it('aberto pelo treino: treino (sem treino em andamento quem decide é resolveTarget)', () => {
    const fromSession: CatalogOrigin = { kind: 'session', sessionId: 'L1' };
    assert.equal(defaultTarget({ hasLiveSession: true, origin: fromSession, draftIsEmpty: false }), 'session');
    assert.equal(defaultTarget({ hasLiveSession: false, origin: fromSession, draftIsEmpty: true }), 'draft');
  });

  it('catálogo independente mantém a regra anterior', () => {
    const none: CatalogOrigin = { kind: 'none' };
    assert.equal(defaultTarget({ hasLiveSession: true, origin: none, draftIsEmpty: true }), 'session');
    assert.equal(defaultTarget({ hasLiveSession: true, origin: none, draftIsEmpty: false }), 'draft');
  });
});

describe('retorno depois de incluir', () => {
  it('só caminhos internos fixos, pelo destino EFETIVO (inclusive trocado no seletor)', () => {
    const fromRoutine: CatalogOrigin = { kind: 'routine', routineId: 'w-1' };
    const fromSession: CatalogOrigin = { kind: 'session', sessionId: 'L1' };
    assert.equal(returnPathAfterAdd(fromRoutine, 'draft'), ROUTINE_RETURN_PATH);
    assert.equal(returnPathAfterAdd(fromSession, 'session'), SESSION_RETURN_PATH);
    // Seletor trocado manualmente: volta para onde o exercício realmente entrou.
    assert.equal(returnPathAfterAdd(fromRoutine, 'session'), SESSION_RETURN_PATH);
    assert.equal(returnPathAfterAdd(fromSession, 'draft'), ROUTINE_RETURN_PATH);
    assert.equal(ROUTINE_RETURN_PATH, '/dashboard#workout-form');
    assert.equal(SESSION_RETURN_PATH, '/train');
  });

  it('catálogo independente: fica no catálogo (comportamento atual)', () => {
    for (const target of ['draft', 'session'] as CatalogTarget[]) {
      assert.equal(returnPathAfterAdd({ kind: 'none' }, target), null);
    }
  });
});

describe('inclusão na rotina', () => {
  it('rotina nova com treino em andamento: entra no rascunho e não no treino', () => {
    const store = tab(new MemoryStorage());
    const origin: CatalogOrigin = { kind: 'routine', routineId: null };
    const target = defaultTarget({ hasLiveSession: true, origin, draftIsEmpty: true });
    assert.equal(target, 'draft');
    assert.deepEqual(addToDraft(store, origin, 'L-ativo'), { status: 'added' });
    assert.equal(store.getSnapshot().exercises.length, 1);
    assert.equal(returnPathAfterAdd(origin, target), ROUTINE_RETURN_PATH);
  });

  it('edição de rotina existente: confere o ID e preserva título, descrição e exercícios', () => {
    const store = tab(new MemoryStorage());
    store.update(() => ({
      ...draftFromWorkout(
        { ...ROUTINE, exercises: [{ exerciseId: 'ex-bench', name: 'Supino', sets: [{ weight: 40, reps: 8 }] }] },
        counter('w'),
      ),
      title: 'Peito (alterado, ainda não salvo)',
    }));
    const outcome = addToDraft(store, { kind: 'routine', routineId: 'w-1' }, null);
    assert.deepEqual(outcome, { status: 'added' });
    const draft = store.getSnapshot();
    assert.equal(draft.editingId, 'w-1');
    assert.equal(draft.title, 'Peito (alterado, ainda não salvo)');
    assert.equal(draft.description, 'Força');
    assert.deepEqual(
      draft.exercises.map((e) => e.name),
      ['Supino', 'Agachamento'],
    );
    assert.deepEqual(draft.exercises[0].sets, [{ weight: 40, reps: 8 }]);
  });

  it('preservação do rascunho: o que foi digitado continua depois de incluir e "navegar"', () => {
    const storage = new MemoryStorage();
    const before = tab(storage);
    before.update((d) => ({ ...d, title: 'Pernas', description: 'Quinta', weekdays: [4] }));
    assert.deepEqual(addToDraft(before, { kind: 'routine', routineId: null }, null), { status: 'added' });
    // Navegar para o dashboard: outra instância lê o mesmo storage.
    const after = tab(storage).getSnapshot();
    assert.equal(after.title, 'Pernas');
    assert.equal(after.description, 'Quinta');
    assert.deepEqual(after.weekdays, [4]);
    assert.equal(after.exercises.length, 1);
  });

  it('exercício duplicado com confirmação cancelada: nada muda e não há retorno', () => {
    const store = tab(new MemoryStorage());
    store.update((d) => addCatalogExercise(d, SQUAT, counter('p')).draft);
    const snapshot = store.getSnapshot();
    const outcome = addToDraft(store, { kind: 'routine', routineId: null }, null, () => false);
    assert.deepEqual(outcome, { status: 'cancelled' });
    assert.equal(store.getSnapshot(), snapshot);
  });

  it('exercício duplicado confirmado: entra de novo (intencional)', () => {
    const store = tab(new MemoryStorage());
    store.update((d) => addCatalogExercise(d, SQUAT, counter('p')).draft);
    assert.deepEqual(addToDraft(store, { kind: 'routine', routineId: null }, null, () => true), { status: 'added' });
    assert.equal(store.getSnapshot().exercises.length, 2);
  });
});

describe('mudança de contexto entre abas', () => {
  it('outra aba passou a editar outra rotina: nada é incluído e a origem não confere', () => {
    const storage = new MemoryStorage();
    const tabA = tab(storage);
    tabA.update(() => draftFromWorkout(ROUTINE, counter('w')));
    const tabB = tab(storage);
    tabB.update(() => draftFromWorkout({ ...ROUTINE, id: 'w-2', title: 'Costas' }, counter('w')));
    tabA.refreshFromStorage(); // o que o evento `storage` do navegador faz na aba A

    const outcome = addToDraft(tabA, { kind: 'routine', routineId: 'w-1' }, null);
    assert.deepEqual(outcome, { status: 'mismatch', reason: 'routine-changed' });
    assert.equal(tabA.getSnapshot().editingId, 'w-2');
    assert.equal(tabA.getSnapshot().exercises.length, 0);
  });

  it('rotina nova aberta, mas outra aba começou a editar uma rotina salva: não inclui', () => {
    const storage = new MemoryStorage();
    const tabA = tab(storage);
    tab(storage).update(() => draftFromWorkout(ROUTINE, counter('w')));
    tabA.refreshFromStorage();
    assert.deepEqual(addToDraft(tabA, { kind: 'routine', routineId: null }, null), {
      status: 'mismatch',
      reason: 'routine-changed',
    });
  });

  it('o contexto muda enquanto a confirmação de duplicado está aberta: não inclui', () => {
    const storage = new MemoryStorage();
    const tabA = tab(storage);
    tabA.update(() => addCatalogExercise(emptyDraft(), SQUAT, counter('p')).draft);
    const outcome = addToDraft(tabA, { kind: 'routine', routineId: null }, null, () => {
      tab(storage).update(() => draftFromWorkout(ROUTINE, counter('w')));
      tabA.refreshFromStorage();
      return true;
    });
    assert.deepEqual(outcome, { status: 'mismatch', reason: 'routine-changed' });
  });

  it('o treino em andamento foi trocado (outro localId) ou finalizado: não inclui', () => {
    const before = startLive();
    assert.deepEqual(addToSession({ kind: 'session', sessionId: 'outro-treino' }), {
      status: 'mismatch',
      reason: 'session-changed',
    });
    assert.equal(liveStore.getSnapshot(), before);
    liveStore.clear();
    assert.deepEqual(addToSession({ kind: 'session', sessionId: before.localId }), {
      status: 'mismatch',
      reason: 'no-session',
    });
    assert.equal(liveStore.getSnapshot(), null);
  });
});

describe('inclusão no treino em andamento', () => {
  it('confere o localId, inclui com uma série vazia, marca para sincronizar e volta para /train', () => {
    const started = startLive();
    const synced = { ...started, serverId: 'srv-1', syncedAt: started.updatedAt };
    liveStore.set(synced);
    assert.equal(hasPendingSync(synced), false);
    const origin: CatalogOrigin = { kind: 'session', sessionId: synced.localId };
    assert.deepEqual(addToSession(origin), { status: 'added' });
    const live = liveStore.getSnapshot()!;
    assert.equal(live.localId, synced.localId);
    assert.equal(live.exercises.length, 1);
    assert.equal(live.exercises[0].exerciseId, SQUAT.id);
    assert.equal(live.exercises[0].sets.length, 1);
    assert.equal(hasPendingSync(live), true); // editLive → sincroniza depois
    assert.equal(returnPathAfterAdd(origin, 'session'), SESSION_RETURN_PATH);
  });

  it('link antigo sem sessao= continua funcionando (só destino=treino)', () => {
    startLive();
    assert.deepEqual(addToSession({ kind: 'session', sessionId: null }), { status: 'added' });
  });

  it('duplicado cancelado no treino: nada muda', () => {
    startLive();
    addToSession({ kind: 'none' });
    const snapshot = liveStore.getSnapshot();
    assert.deepEqual(addToSession({ kind: 'none' }, () => false), { status: 'cancelled' });
    assert.equal(liveStore.getSnapshot(), snapshot);
  });

  it('destino manual trocado para o treino (aberto pela rotina): sem ID de treino a conferir', () => {
    startLive();
    const origin: CatalogOrigin = { kind: 'routine', routineId: 'w-1' };
    assert.deepEqual(addToSession(origin, () => true, 'w-1'), { status: 'added' });
    assert.equal(returnPathAfterAdd(origin, 'session'), SESSION_RETURN_PATH);
  });

  it('destino manual trocado para a rotina (aberto pelo treino): inclui no rascunho e volta à rotina', () => {
    const store = tab(new MemoryStorage());
    const origin: CatalogOrigin = { kind: 'session', sessionId: 'L-1' };
    assert.deepEqual(addToDraft(store, origin, 'L-1'), { status: 'added' });
    assert.equal(returnPathAfterAdd(origin, 'draft'), ROUTINE_RETURN_PATH);
  });
});

describe('performCatalogAdd: só grava quando a inclusão é válida', () => {
  it('contexto divergente: não tenta incluir nem gravar', () => {
    let attempts = 0;
    const outcome = performCatalogAdd({
      check: () => ({ ok: false, reason: 'routine-changed' }),
      attempt: () => {
        attempts += 1;
        return { status: 'invalid' };
      },
      confirmDuplicate: () => true,
    });
    assert.deepEqual(outcome, { status: 'mismatch', reason: 'routine-changed' });
    assert.equal(attempts, 0);
  });

  it('inclusão inválida (ex.: o treino sumiu entre a conferência e a inclusão): não grava', () => {
    const outcome = performCatalogAdd({
      check: () => ({ ok: true }),
      attempt: () => ({ status: 'invalid' }),
      confirmDuplicate: () => true,
    });
    assert.deepEqual(outcome, { status: 'invalid' });
  });

  it('grava uma única vez, só depois de todas as conferências', () => {
    const calls: string[] = [];
    const outcome = performCatalogAdd({
      check: () => {
        calls.push('check');
        return { ok: true };
      },
      attempt: (allowDuplicate) => {
        calls.push(`attempt:${allowDuplicate}`);
        return allowDuplicate ? { status: 'added', commit: () => calls.push('commit') } : { status: 'duplicate' };
      },
      confirmDuplicate: () => {
        calls.push('confirm');
        return true;
      },
    });
    assert.deepEqual(outcome, { status: 'added' });
    assert.deepEqual(calls, ['check', 'attempt:false', 'confirm', 'check', 'attempt:true', 'commit']);
  });
});

describe('clique duplo', () => {
  it('o segundo clique durante a navegação é ignorado', () => {
    let time = 1000;
    const guard = createClickGuard(() => time);
    assert.equal(guard.tryEnter(5000), true);
    time += 150; // duplo clique
    assert.equal(guard.tryEnter(5000), false);
  });

  it('duplo clique real (handleAddClick): só UMA inclusão e UMA navegação', () => {
    const store = tab(new MemoryStorage());
    const catalog = mountCatalog(store, 'destino=rotina');
    assert.equal(catalog.click().status, 'done');
    catalog.advance(100);
    assert.deepEqual(catalog.click(), { status: 'ignored' });
    assert.equal(store.getSnapshot().exercises.length, 1);
    assert.deepEqual(catalog.navigations, [ROUTINE_RETURN_PATH]);
  });

  it('a navegação só acontece DEPOIS de gravar', () => {
    const store = tab(new MemoryStorage());
    let exercisesWhenNavigating = -1;
    handleAddClick({
      guard: createClickGuard(() => 0),
      origin: { kind: 'routine', routineId: null },
      target: 'draft',
      add: () => addToDraft(store, { kind: 'routine', routineId: null }, null),
      navigate: () => {
        exercisesWhenNavigating = store.getSnapshot().exercises.length;
      },
    });
    assert.equal(exercisesWhenNavigating, 1);
  });

  it('a trava vence sozinha: os botões nunca ficam presos', () => {
    let time = 0;
    const guard = createClickGuard(() => time);
    guard.tryEnter(5000);
    time += 5000;
    assert.equal(guard.isBusy(), false);
    assert.equal(guard.tryEnter(5000), true);
  });

  it('cancelado ou com erro: a trava é solta na hora', () => {
    const guard = createClickGuard(() => 0);
    guard.tryEnter(5000);
    guard.release();
    assert.equal(guard.tryEnter(5000), true);
  });

  it('catálogo independente: inclui, não navega e trava só o suficiente para o duplo clique', () => {
    const store = tab(new MemoryStorage());
    const catalog = mountCatalog(store, '');
    assert.deepEqual(catalog.click(), { status: 'done', outcome: { status: 'added' }, returnTo: null });
    catalog.advance(STAY_HOLD_MS / 2);
    assert.deepEqual(catalog.click(), { status: 'ignored' });
    catalog.advance(STAY_HOLD_MS / 2);
    assert.equal(catalog.click().status, 'done');
    assert.deepEqual(catalog.navigations, []);
  });

  it('inclusão que não acontece solta a trava na hora (pode tentar de novo)', () => {
    const store = tab(new MemoryStorage());
    store.update((d) => addCatalogExercise(d, SQUAT, counter('p')).draft);
    const catalog = mountCatalog(store, 'destino=rotina');
    assert.deepEqual(catalog.click(() => false), {
      status: 'done',
      outcome: { status: 'cancelled' },
      returnTo: null,
    });
    assert.equal(catalog.click().status, 'done'); // sem esperar NAVIGATION_HOLD_MS
    assert.ok(NAVIGATION_HOLD_MS > STAY_HOLD_MS);
  });
});

describe('regressão: origem sempre da URL atual (página montada)', () => {
  it('1. aberto pela rotina e depois /exercises sem remontar: vira catálogo independente', () => {
    const store = tab(new MemoryStorage());
    const catalog = mountCatalog(store, 'destino=rotina');
    assert.deepEqual(catalog.origin(), { kind: 'routine', routineId: null });
    catalog.goTo(''); // menu "Catálogo": mesma página, só a busca mudou
    assert.deepEqual(catalog.origin(), { kind: 'none' });
    assert.deepEqual(catalog.click(), { status: 'done', outcome: { status: 'added' }, returnTo: null });
    assert.deepEqual(catalog.navigations, []); // fica no catálogo
  });

  it('2. parâmetros trocados com a página montada: cada clique usa a origem da URL de agora', () => {
    const store = tab(new MemoryStorage());
    const live = startLive();
    const catalog = mountCatalog(store, 'destino=rotina&q=supino');
    assert.equal(catalog.target(), 'draft');
    catalog.goTo(`destino=treino&sessao=${live.localId}&q=supino&page=2`);
    assert.deepEqual(catalog.origin(), { kind: 'session', sessionId: live.localId });
    assert.equal(catalog.target(), 'session');
    catalog.click();
    assert.deepEqual(catalog.navigations, [SESSION_RETURN_PATH]);
    assert.equal(liveStore.getSnapshot()!.exercises.length, 1);
    assert.equal(store.getSnapshot().exercises.length, 0);
  });

  it('2b. escolha manual feita numa origem não vaza para outra', () => {
    const store = tab(new MemoryStorage());
    const live = startLive();
    const catalog = mountCatalog(store, `destino=treino&sessao=${live.localId}`);
    catalog.choose('draft');
    assert.equal(catalog.target(), 'draft');
    catalog.goTo('destino=rotina');
    catalog.goTo(`destino=treino&sessao=${live.localId}`);
    assert.equal(catalog.target(), 'draft'); // mesma origem: a escolha continua
    catalog.goTo('');
    assert.equal(catalog.target(), 'session'); // outra origem: sem escolha, regra padrão (rascunho vazio)
  });

  it('3. "Começar treino livre": a origem acompanha o router.replace', () => {
    const store = tab(new MemoryStorage());
    const catalog = mountCatalog(store, 'destino=treino&sessao=L-finalizado&q=remada');
    const { session, replaceLands } = catalog.startFree();
    // Antes do replace chegar à URL: o override já aponta para a sessão nova.
    assert.deepEqual(catalog.origin(), { kind: 'session', sessionId: session.localId });
    assert.equal(catalog.target(), 'session');
    replaceLands();
    assert.deepEqual(catalog.origin(), { kind: 'session', sessionId: session.localId });
    catalog.click();
    assert.deepEqual(catalog.navigations, [SESSION_RETURN_PATH]);
    assert.equal(liveStore.getSnapshot()!.exercises.length, 1);
  });

  it('3b. override não sobrevive a uma navegação para outra URL', () => {
    const override: OriginOverride = { search: 'destino=treino&sessao=A', origin: { kind: 'session', sessionId: 'B' } };
    assert.deepEqual(resolveOrigin('destino=treino&sessao=A', override), { kind: 'session', sessionId: 'B' });
    assert.deepEqual(resolveOrigin('', override), { kind: 'none' });
    assert.deepEqual(resolveOrigin('destino=rotina', override), { kind: 'routine', routineId: null });
  });

  it('originAfterFreeStart só troca a referência quando aberto pelo treino', () => {
    const routine: CatalogOrigin = { kind: 'routine', routineId: 'w-1' };
    assert.equal(originAfterFreeStart(routine, 'N'), routine);
    assert.equal(originAfterFreeStart({ kind: 'none' }, 'N').kind, 'none');
    assert.deepEqual(originAfterFreeStart({ kind: 'session', sessionId: 'old' }, 'N'), { kind: 'session', sessionId: 'N' });
  });
});

describe('regressão: treino de origem já finalizado', () => {
  it('4. aberto pelo treino, sessão finalizada: nada entra na rotina, fica no catálogo com aviso', () => {
    const store = tab(new MemoryStorage());
    store.update((d) => ({ ...d, title: 'Rascunho intacto' }));
    const live = startLive();
    const catalog = mountCatalog(store, `destino=treino&sessao=${live.localId}`);
    liveStore.clear(); // treino finalizado (nesta ou em outra aba)
    const before = store.getSnapshot();
    assert.equal(catalog.target(), 'session');
    const result = catalog.click();
    assert.deepEqual(result, {
      status: 'done',
      outcome: { status: 'mismatch', reason: 'no-session' },
      returnTo: null,
    });
    assert.equal(store.getSnapshot(), before);
    assert.equal(store.getSnapshot().exercises.length, 0);
    assert.deepEqual(catalog.navigations, []); // não vai para o dashboard
    assert.equal(contextMessage('no-session'), 'Não há treino em andamento. Nada foi adicionado.');
    assert.equal(catalog.click().status, 'done'); // trava solta: o usuário pode agir
  });

  it('4b. link de treino antigo (sem sessao=) e sem treino: também não cai na rotina', () => {
    const store = tab(new MemoryStorage());
    const catalog = mountCatalog(store, 'destino=treino');
    assert.deepEqual(catalog.click(), {
      status: 'done',
      outcome: { status: 'mismatch', reason: 'no-session' },
      returnTo: null,
    });
    assert.equal(store.getSnapshot().exercises.length, 0);
  });

  it('5. escolha manual explícita da rotina continua valendo (com ou sem treino)', () => {
    const store = tab(new MemoryStorage());
    const live = startLive();
    const catalog = mountCatalog(store, `destino=treino&sessao=${live.localId}`);
    catalog.choose('draft');
    catalog.click();
    assert.equal(store.getSnapshot().exercises.length, 1);
    assert.deepEqual(catalog.navigations, [ROUTINE_RETURN_PATH]);

    // Treino finalizado depois da escolha: a escolha explícita da rotina segue válida.
    liveStore.clear();
    catalog.advance(NAVIGATION_HOLD_MS);
    assert.equal(catalog.target(), 'draft');
    catalog.click(() => true);
    assert.equal(store.getSnapshot().exercises.length, 2);
  });

  it('resolveTarget: tabela de decisão', () => {
    const fromSession: CatalogOrigin = { kind: 'session', sessionId: 'L1' };
    const fromRoutine: CatalogOrigin = { kind: 'routine', routineId: null };
    const none: CatalogOrigin = { kind: 'none' };
    const t = (hasLiveSession: boolean, origin: CatalogOrigin, choice: CatalogTarget | null, draftIsEmpty = true) =>
      resolveTarget({ hasLiveSession, origin, choice, draftIsEmpty });
    // Sem treino.
    assert.equal(t(false, fromSession, null), 'session'); // → no-session, nunca a rotina calada
    assert.equal(t(false, fromSession, 'session'), 'session');
    assert.equal(t(false, fromSession, 'draft'), 'draft'); // escolha explícita
    assert.equal(t(false, fromRoutine, null), 'draft');
    assert.equal(t(false, none, null), 'draft');
    assert.equal(t(false, none, 'session'), 'draft'); // sem treino, nada a escolher
    // Com treino.
    assert.equal(t(true, fromSession, null), 'session');
    assert.equal(t(true, fromRoutine, null), 'draft');
    assert.equal(t(true, fromRoutine, 'session'), 'session');
    assert.equal(t(true, none, null, true), 'session');
    assert.equal(t(true, none, null, false), 'draft');
  });
});
