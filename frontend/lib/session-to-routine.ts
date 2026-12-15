/**
 * Transformar um treino livre CONCLUÍDO em rascunho de rotina.
 *
 * - Oferecida SÓ logo após finalizar um treino livre: a origem vem da sessão local (sempre
 *   conhecida), e não da API, que deduz a origem de registros antigos sem ela.
 * - A fonte dos dados é o treino gravado no servidor (GET /sessions/:id): só as séries realizadas.
 * - Nada aqui grava na API. O resultado é um rascunho comum (o mesmo do dashboard), salvo pelo
 *   fluxo normal de criação de rotina, com as mesmas validações e o mesmo limite.
 * - O treino concluído nunca é alterado: ele é só lido.
 * - O que foi FEITO vira apenas o ponto de partida das metas: o formulário avisa para revisar.
 *   Aquecimentos e drop sets não viram metas (mesma regra de "série de trabalho" da sugestão
 *   de carga).
 */
import type { StorageLike } from './draft-store';
import { isWorkSet } from './load-suggestion';
import { createPersistedStore } from './persisted-store';
import type { DraftExercise, UidFactory, WorkoutDraft } from './workout-draft';
import { isDraftEmpty } from './workout-draft';

/* ------------------------------- treino concluído ------------------------------- */

/** Treino concluído como devolvido por GET /sessions/:id (só o que esta funcionalidade usa). */
export interface CompletedSessionView {
  id: string;
  status?: string | null;
  /** Ausente ou nulo = origem desconhecida (não é tratado como treino livre). */
  origin?: 'planned' | 'free' | null;
  title: string;
  startedAt: string;
  exercises: {
    exerciseId?: string | null;
    name: string;
    sets: { type: string; weight: number; reps: number }[];
  }[];
}

/** Só treinos livres concluídos e com exercícios podem virar rotina. Origem desconhecida: não. */
export function isConvertibleSession(session: Pick<CompletedSessionView, 'status' | 'origin' | 'exercises'>): boolean {
  const status = session.status ?? 'completed';
  return status === 'completed' && session.origin === 'free' && (session.exercises?.length ?? 0) > 0;
}

/** IDs de treino aceitos na URL (o ID entra no caminho da API, então só UUID). */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseSessionIdParam(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return SESSION_ID.test(trimmed) ? trimmed.toLowerCase() : null;
}

/** Para onde ir ao finalizar: treino livre leva o ID para o histórico oferecer a conversão. */
export function historyPathAfterFinish(sessionId: string, origin: 'planned' | 'free'): string {
  const id = parseSessionIdParam(sessionId);
  if (origin !== 'free' || !id) return '/history?concluido=1';
  return `/history?concluido=1&converter=${id}`;
}

/**
 * ID a oferecer no histórico: o da URL, desde que seja o treino livre que ESTE aparelho acabou de
 * finalizar (registrado no fluxo de finalização). URL montada à mão não basta.
 */
export function offerSessionId(urlParam: string | null | undefined, finishedFreeId: string | null): string | null {
  const id = parseSessionIdParam(urlParam);
  return id !== null && id === finishedFreeId ? id : null;
}

/* ----------------------------------- rascunho ----------------------------------- */

/** "15/12" na data local do aparelho. */
export function formatDayMonth(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${String(date.getDate()).padStart(2, '0')}/${String(date.getMonth() + 1).padStart(2, '0')}`;
}

const GENERIC_TITLES = new Set(['treino livre', 'treino']);

/** Nome inicial (editável): o título do treino; se for o genérico, "Treino livre de 15/12". */
export function suggestedRoutineTitle(
  sessionTitle: string,
  startedAt: string,
  formatDate: (iso: string) => string = formatDayMonth,
): string {
  const title = sessionTitle.trim();
  if (title !== '' && !GENERIC_TITLES.has(title.toLowerCase())) return title.slice(0, 255);
  const day = formatDate(startedAt);
  return day ? `Treino livre de ${day}` : 'Treino livre';
}

/** De onde veio o rascunho atual (aviso no formulário) e o que precisa de revisão. */
export interface RoutineSource {
  sessionId: string;
  sessionTitle: string;
  sessionStartedAt: string;
  /** `uid` dos exercícios criados pela conversão: ligam este aviso a ESTE rascunho. */
  exerciseUids: string[];
  /** Exercícios que só tinham aquecimento ou drop: entram sem séries e exigem configuração. */
  reviewUids: string[];
}

/**
 * Monta o rascunho de rotina: mesma ordem, exercícios repetidos preservados, só as séries de
 * trabalho (normal e falha) como ponto de partida. Exercício sem série de trabalho entra sem
 * séries (o formulário não tem padrão de série) e marcado para revisão: salvar exige configurá-lo.
 */
export function draftFromCompletedSession(
  session: CompletedSessionView,
  makeUid: UidFactory,
  formatDate: (iso: string) => string = formatDayMonth,
): { draft: WorkoutDraft; source: RoutineSource } {
  const reviewUids: string[] = [];
  const exercises: DraftExercise[] = session.exercises.map((exercise) => {
    const uid = makeUid();
    const sets = exercise.sets
      .filter(isWorkSet)
      .map((set) => ({ weight: Number(set.weight), reps: Number(set.reps) }));
    if (sets.length === 0) reviewUids.push(uid);
    return {
      uid,
      ...(exercise.exerciseId ? { exerciseId: exercise.exerciseId } : {}),
      name: exercise.name,
      sets,
    };
  });
  return {
    draft: {
      editingId: null,
      title: suggestedRoutineTitle(session.title, session.startedAt, formatDate),
      description: '',
      exercises,
      weekdays: [],
    },
    source: {
      sessionId: session.id,
      sessionTitle: session.title,
      sessionStartedAt: session.startedAt,
      exerciseUids: exercises.map((exercise) => exercise.uid),
      reviewUids,
    },
  };
}

/**
 * O aviso de origem vale só para o rascunho que nasceu da conversão: rotina nova (sem
 * `editingId`) que ainda contém pelo menos um exercício criado por ela.
 */
export function sourceForDraft(source: RoutineSource | null, draft: WorkoutDraft): RoutineSource | null {
  if (!source || draft.editingId !== null) return null;
  const uids = new Set(source.exerciseUids);
  return draft.exercises.some((exercise) => uids.has(exercise.uid)) ? source : null;
}

/** Exercícios do rascunho que ainda precisam de séries (só tinham aquecimento ou drop). */
export function pendingReview(source: RoutineSource | null, draft: WorkoutDraft): DraftExercise[] {
  if (!source) return [];
  const uids = new Set(source.reviewUids);
  return draft.exercises.filter((exercise) => uids.has(exercise.uid) && exercise.sets.length === 0);
}

/* ------------------------------ armazenamento local ------------------------------ */

export const routineSourceKey = (userKey: string) => `fittrack:routine-source:v1:${userKey}`;
export const convertedSessionsKey = (userKey: string) => `fittrack:converted-sessions:v1:${userKey}`;
export const finishedFreeKey = (userKey: string) => `fittrack:finished-free-session:v1:${userKey}`;
/** Quantos treinos convertidos guardar (os mais recentes). */
export const MAX_CONVERTED_SESSIONS = 50;
const NO_CONVERTED: readonly string[] = Object.freeze([]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item !== '') : [];
}

export function parseRoutineSource(value: unknown): RoutineSource | null {
  if (!isRecord(value)) return null;
  const { sessionId, sessionTitle, sessionStartedAt } = value;
  if (typeof sessionId !== 'string' || !parseSessionIdParam(sessionId)) return null;
  if (typeof sessionTitle !== 'string' || typeof sessionStartedAt !== 'string') return null;
  const exerciseUids = stringList(value.exerciseUids);
  if (exerciseUids.length === 0) return null;
  const known = new Set(exerciseUids);
  return {
    sessionId,
    sessionTitle,
    sessionStartedAt,
    exerciseUids,
    reviewUids: stringList(value.reviewUids).filter((uid) => known.has(uid)),
  };
}

export function parseConvertedSessions(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((id): id is string => typeof id === 'string' && parseSessionIdParam(id) !== null).slice(-MAX_CONVERTED_SESSIONS);
}

/**
 * Stores por usuário: treino livre recém-finalizado (oferta), origem do rascunho pendente e
 * treinos já transformados em rotina NESTE aparelho.
 */
export function createRoutineSourceStores(storage: StorageLike | null, getUserKey: () => string) {
  return {
    finishedFree: createPersistedStore<string | null>({
      storage,
      getUserKey,
      keyFor: finishedFreeKey,
      empty: null,
      isEmpty: (value) => value === null,
      parse: (raw) => (typeof raw === 'string' ? parseSessionIdParam(raw) : null),
    }),
    sources: createPersistedStore<RoutineSource | null>({
      storage,
      getUserKey,
      keyFor: routineSourceKey,
      empty: null,
      isEmpty: (value) => value === null,
      parse: parseRoutineSource,
    }),
    converted: createPersistedStore<readonly string[]>({
      storage,
      getUserKey,
      keyFor: convertedSessionsKey,
      empty: NO_CONVERTED,
      isEmpty: (value) => value.length === 0,
      parse: parseConvertedSessions,
    }),
  };
}

export type RoutineSourceStores = ReturnType<typeof createRoutineSourceStores>;

/**
 * Fluxo de finalização (API já confirmou): guarda o ID SÓ se a sessão local nasceu como treino
 * livre. Treino de rotina limpa qualquer oferta anterior. Devolve o caminho do histórico.
 */
export function recordFinishedSession(
  stores: RoutineSourceStores,
  sessionId: string,
  origin: 'planned' | 'free',
): string {
  const id = parseSessionIdParam(sessionId);
  stores.finishedFree.set(origin === 'free' ? id : null);
  return historyPathAfterFinish(sessionId, origin);
}

/**
 * Rotina salva com sucesso (chamado pelo dashboard SÓ depois da confirmação da API): se o
 * rascunho salvo veio de um treino, registra o treino como convertido. O aviso é limpo em seguida
 * pelo descarte normal do rascunho.
 */
export function recordSavedConversion(stores: RoutineSourceStores, savedDraft: WorkoutDraft): void {
  const source = sourceForDraft(stores.sources.getSnapshot(), savedDraft);
  if (!source) return;
  stores.converted.update((list) =>
    [...list.filter((id) => id !== source.sessionId), source.sessionId].slice(-MAX_CONVERTED_SESSIONS),
  );
}

/* ------------------------------------ ação ------------------------------------ */

export interface WorkoutQuotaView {
  used: number;
  limit: number;
  remaining: number;
}

export type PrepareResult =
  /** Rascunho pronto (ou já existente deste mesmo treino): abrir o formulário da rotina. */
  | { status: 'ready'; reused: boolean }
  | { status: 'cancelled' }
  | { status: 'not-eligible' }
  | { status: 'error'; message: string };

export const LOAD_SESSION_ERROR = 'Não foi possível carregar este treino. Verifique sua conexão e tente novamente.';
export const NOT_ELIGIBLE_MESSAGE = 'Só treinos livres concluídos podem ser transformados em rotina.';

/**
 * "Salvar como rotina" (cartão logo após finalizar um treino livre). Lê o treino no servidor, pede as
 * confirmações necessárias e só então troca o rascunho local. Não chama nenhuma rota de escrita.
 */
export async function prepareRoutineFromSession(deps: {
  sessionId: string;
  fetchSession: (id: string) => Promise<CompletedSessionView>;
  fetchQuota: () => Promise<WorkoutQuotaView>;
  drafts: { getSnapshot(): WorkoutDraft; update(change: (draft: WorkoutDraft) => WorkoutDraft): void };
  stores: RoutineSourceStores;
  confirm: (message: string) => boolean;
  makeUid: UidFactory;
  formatDate?: (iso: string) => string;
}): Promise<PrepareResult> {
  const { drafts, stores, confirm } = deps;
  const sessionId = parseSessionIdParam(deps.sessionId);
  // Só o treino livre que este aparelho acabou de finalizar (origem conhecida, não deduzida).
  if (!sessionId || stores.finishedFree.getSnapshot() !== sessionId) return { status: 'not-eligible' };

  let session: CompletedSessionView;
  try {
    session = await deps.fetchSession(sessionId);
  } catch {
    return { status: 'error', message: LOAD_SESSION_ERROR };
  }
  if (!isConvertibleSession(session) || parseSessionIdParam(session.id) !== sessionId) {
    return { status: 'not-eligible' };
  }

  // Já há um rascunho pendente deste mesmo treino: reabre-o em vez de recriar (sem perguntas).
  if (sourceForDraft(stores.sources.getSnapshot(), drafts.getSnapshot())?.sessionId === sessionId) {
    stores.finishedFree.clear();
    return { status: 'ready', reused: true };
  }

  if (stores.converted.getSnapshot().includes(sessionId)) {
    if (!confirm('Você já criou uma rotina a partir deste treino neste aparelho. Criar outra rotina a partir dele?')) {
      return { status: 'cancelled' };
    }
  }

  try {
    const quota = await deps.fetchQuota();
    if (quota.remaining <= 0) {
      const question =
        `Você já tem ${quota.used} de ${quota.limit} rotinas, o máximo permitido. Para salvar esta, ` +
        'será preciso excluir uma. Preparar o rascunho mesmo assim? Ele fica guardado neste aparelho.';
      if (!confirm(question)) return { status: 'cancelled' };
    }
  } catch {
    // Sem a cota, segue: o dashboard e o servidor continuam garantindo o limite ao salvar.
  }

  // Lido de novo depois das esperas de rede: outra aba pode ter mudado o rascunho.
  const current = drafts.getSnapshot();
  if (!isDraftEmpty(current)) {
    const question = current.editingId
      ? 'Há uma edição de rotina não salva. Descartá-la e montar a rotina a partir deste treino?'
      : 'Há um rascunho de rotina não salvo. Substituí-lo pela rotina deste treino?';
    if (!confirm(question)) return { status: 'cancelled' };
  }

  const { draft, source } = draftFromCompletedSession(session, deps.makeUid, deps.formatDate);
  drafts.update(() => draft);
  stores.sources.set(source);
  stores.finishedFree.clear(); // oferta atendida (o rascunho guarda o resto)
  return { status: 'ready', reused: false };
}
