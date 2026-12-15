import { addCatalogExerciseToSession, type LiveSession, type UidFactory } from './session';
import { addCatalogExercise, type CatalogExerciseRef, type WorkoutDraft } from './workout-draft';

/**
 * De onde o catálogo foi aberto e para onde voltar depois de incluir um exercício.
 *
 * O contexto viaja na URL do catálogo (`destino`, `rotina`, `sessao`), mas o endereço de volta
 * NUNCA vem dela: é sempre um dos caminhos fixos abaixo, escolhido pelo destino efetivo da
 * inclusão. Assim nenhuma URL recebida chega ao `router.push`.
 */

/** Volta para o formulário da rotina (o dashboard abre e rola até ele com esta âncora). */
export const ROUTINE_RETURN_PATH = '/dashboard#workout-form';
/** Volta para o treino em andamento (só existe um por usuário). */
export const SESSION_RETURN_PATH = '/train';

/** Onde o exercício escolhido entra: no treino em andamento ou na rotina em montagem/edição. */
export type CatalogTarget = 'session' | 'draft';

export type CatalogOrigin =
  /** Aberto pelo formulário da rotina. `routineId` null = rotina nova (ainda sem ID). */
  | { kind: 'routine'; routineId: string | null }
  /** Aberto pelo treino em andamento. `sessionId` = `localId` da sessão (null em links antigos). */
  | { kind: 'session'; sessionId: string | null }
  /** Catálogo aberto de forma independente (menu): sem retorno automático. */
  | { kind: 'none' };

type ParamsLike = { get(name: string): string | null };

/** IDs vindos da URL: só usados para COMPARAR com os stores, nunca para navegar. */
function idParam(params: ParamsLike, name: string): string | null {
  const value = params.get(name)?.trim();
  return value ? value.slice(0, 200) : null;
}

/** Lê a origem da URL do catálogo. Valor desconhecido de `destino` = catálogo independente. */
export function parseCatalogOrigin(params: ParamsLike): CatalogOrigin {
  const destino = params.get('destino');
  if (destino === 'rotina') return { kind: 'routine', routineId: idParam(params, 'rotina') };
  if (destino === 'treino') return { kind: 'session', sessionId: idParam(params, 'sessao') };
  return { kind: 'none' };
}

/** Parâmetros de contexto para manter nas URLs internas do catálogo (busca, filtros, evolução). */
export function originParams(origin: CatalogOrigin): [string, string][] {
  if (origin.kind === 'routine') {
    return origin.routineId ? [['destino', 'rotina'], ['rotina', origin.routineId]] : [['destino', 'rotina']];
  }
  if (origin.kind === 'session') {
    return origin.sessionId ? [['destino', 'treino'], ['sessao', origin.sessionId]] : [['destino', 'treino']];
  }
  return [];
}

/** Link do formulário da rotina para o catálogo (`editingId` null = rotina nova). */
export function catalogHrefForRoutine(editingId: string | null): string {
  const params = new URLSearchParams(originParams({ kind: 'routine', routineId: editingId }));
  return `/exercises?${params.toString()}`;
}

/** Link do treino em andamento para o catálogo. */
export function catalogHrefForSession(localId: string | null): string {
  const params = new URLSearchParams(originParams({ kind: 'session', sessionId: localId }));
  return `/exercises?${params.toString()}`;
}

/**
 * Destino inicial do seletor. Sem treino em andamento, sempre a rotina. Com treino:
 * a origem decide (rotina → rotina, treino → treino); no catálogo independente vale a regra
 * anterior (rascunho vazio → treino, senão rotina).
 */
export function defaultTarget(input: {
  hasLiveSession: boolean;
  origin: CatalogOrigin;
  draftIsEmpty: boolean;
}): CatalogTarget {
  if (!input.hasLiveSession) return 'draft';
  if (input.origin.kind === 'routine') return 'draft';
  if (input.origin.kind === 'session') return 'session';
  return input.draftIsEmpty ? 'session' : 'draft';
}

export type ContextCheck =
  | { ok: true }
  | { ok: false; reason: 'routine-changed' | 'session-changed' | 'no-session' };

/**
 * Confere, ANTES de alterar qualquer store, se o contexto que abriu o catálogo ainda é o atual
 * (outra aba pode ter trocado a rotina em edição ou o treino). Só confere o ID quando o destino
 * efetivo é o mesmo da origem; com o destino trocado manualmente no seletor não há ID a conferir.
 */
export function checkContext(
  origin: CatalogOrigin,
  target: CatalogTarget,
  current: { draftEditingId: string | null; liveLocalId: string | null },
): ContextCheck {
  if (target === 'session') {
    if (current.liveLocalId === null) return { ok: false, reason: 'no-session' };
    if (origin.kind === 'session' && origin.sessionId !== null && origin.sessionId !== current.liveLocalId) {
      return { ok: false, reason: 'session-changed' };
    }
    return { ok: true };
  }
  if (origin.kind === 'routine' && origin.routineId !== current.draftEditingId) {
    return { ok: false, reason: 'routine-changed' };
  }
  return { ok: true };
}

/** Mensagem para cada divergência de contexto (o usuário continua no catálogo). */
export function contextMessage(reason: Exclude<ContextCheck, { ok: true }>['reason']): string {
  switch (reason) {
    case 'routine-changed':
      return 'A rotina em edição mudou (talvez em outra aba). Nada foi adicionado. Volte à rotina e abra o catálogo de novo.';
    case 'session-changed':
      return 'O treino em andamento mudou (talvez em outra aba). Nada foi adicionado. Volte ao treino e abra o catálogo de novo.';
    case 'no-session':
      return 'Não há treino em andamento. Nada foi adicionado.';
  }
}

/** Para onde ir depois de uma inclusão confirmada; null = ficar no catálogo (comportamento antigo). */
export function returnPathAfterAdd(origin: CatalogOrigin, target: CatalogTarget): string | null {
  if (origin.kind === 'none') return null;
  return target === 'session' ? SESSION_RETURN_PATH : ROUTINE_RETURN_PATH;
}

export type AddAttempt = { status: 'added'; commit: () => void } | { status: 'duplicate' } | { status: 'invalid' };

export type AddOutcome =
  | { status: 'added' }
  | { status: 'cancelled' }
  | { status: 'invalid' }
  | { status: 'mismatch'; reason: Exclude<ContextCheck, { ok: true }>['reason'] };

/**
 * Sequência de uma inclusão: confere o contexto, tenta incluir, pergunta se for repetido
 * (e confere o contexto de novo depois da pergunta) e só então grava (`commit`).
 * Qualquer saída diferente de `added` não altera os stores.
 */
export function performCatalogAdd(steps: {
  check: () => ContextCheck;
  attempt: (allowDuplicate: boolean) => AddAttempt;
  confirmDuplicate: () => boolean;
}): AddOutcome {
  const before = steps.check();
  if (!before.ok) return { status: 'mismatch', reason: before.reason };
  let result = steps.attempt(false);
  if (result.status === 'duplicate') {
    if (!steps.confirmDuplicate()) return { status: 'cancelled' };
    const after = steps.check();
    if (!after.ok) return { status: 'mismatch', reason: after.reason };
    result = steps.attempt(true);
  }
  if (result.status !== 'added') return { status: 'invalid' };
  result.commit();
  return { status: 'added' };
}

/**
 * Trava contra clique duplo com prazo: enquanto ocupada, novos cliques são ignorados; o prazo
 * vence sozinho, então os botões nunca ficam presos (ex.: navegação que não terminou).
 */
export function createClickGuard(now: () => number = () => Date.now()) {
  let busyUntil = 0;
  return {
    /** Tenta começar uma ação; false se outra ainda está em andamento. */
    tryEnter(holdMs: number): boolean {
      const time = now();
      if (time < busyUntil) return false;
      busyUntil = time + holdMs;
      return true;
    },
    /** Mantém ocupada por mais `holdMs` a partir de agora. */
    hold(holdMs: number): void {
      busyUntil = now() + holdMs;
    },
    release(): void {
      busyUntil = 0;
    },
    isBusy(): boolean {
      return now() < busyUntil;
    },
  };
}

export type ClickGuard = ReturnType<typeof createClickGuard>;

/* --------------------- usado diretamente pela página do catálogo --------------------- */

/** Trava depois de incluir e navegar (vence sozinha se a navegação não acontecer). */
export const NAVIGATION_HOLD_MS = 5000;
/** Trava curta depois de incluir sem navegar (catálogo independente): absorve o clique duplo. */
export const STAY_HOLD_MS = 600;

/**
 * Origem atual do catálogo. Vem SEMPRE da URL de agora: o Next 16 não remonta a página quando
 * só a busca muda (ex.: menu "Catálogo" estando em `/exercises?destino=rotina`), então guardar a
 * origem em estado a deixaria velha. `override` cobre só o instante entre "Começar treino livre"
 * e o `router.replace` refletir a nova sessão na URL: vale enquanto a URL for a mesma de quando
 * foi criado, e some sozinho quando a URL muda.
 */
export interface OriginOverride {
  search: string;
  origin: CatalogOrigin;
}

export function resolveOrigin(search: string, override: OriginOverride | null): CatalogOrigin {
  if (override && override.search === search) return override.origin;
  return parseCatalogOrigin(new URLSearchParams(search));
}

/** "Começar treino livre" no catálogo aberto pelo treino: a sessão nova vira a referência. */
export function originAfterFreeStart(origin: CatalogOrigin, newLocalId: string): CatalogOrigin {
  return origin.kind === 'session' ? { kind: 'session', sessionId: newLocalId } : origin;
}

/**
 * Destino efetivo do "+ Adicionar".
 * - Com treino em andamento: a escolha manual do seletor; sem escolha, `defaultTarget`.
 * - Sem treino: aberto pelo treino → 'session' (a inclusão para em `no-session`: o exercício NÃO
 *   vai calado para a rotina nem leva ao dashboard); escolha manual explícita da rotina continua
 *   valendo; nos demais casos, a rotina (comportamento anterior).
 */
export function resolveTarget(input: {
  hasLiveSession: boolean;
  origin: CatalogOrigin;
  choice: CatalogTarget | null;
  draftIsEmpty: boolean;
}): CatalogTarget {
  if (input.hasLiveSession) {
    return input.choice ?? defaultTarget({ hasLiveSession: true, origin: input.origin, draftIsEmpty: input.draftIsEmpty });
  }
  if (input.choice === 'draft') return 'draft';
  return input.origin.kind === 'session' ? 'session' : 'draft';
}

/** O mínimo do store do rascunho usado aqui (o `draftStore` real e o dos testes). */
export interface DraftStoreLike {
  getSnapshot(): WorkoutDraft;
  update(change: (draft: WorkoutDraft) => WorkoutDraft): void;
}

/** Inclusão na rotina (nova ou em edição), com a conferência de contexto antes de gravar. */
export function addExerciseToDraft(deps: {
  store: DraftStoreLike;
  origin: CatalogOrigin;
  liveLocalId: () => string | null;
  ref: CatalogExerciseRef;
  makeUid: UidFactory;
  confirmDuplicate: () => boolean;
}): AddOutcome {
  const { store, origin, ref, makeUid } = deps;
  return performCatalogAdd({
    check: () =>
      checkContext(origin, 'draft', { draftEditingId: store.getSnapshot().editingId, liveLocalId: deps.liveLocalId() }),
    attempt: (allowDuplicate) => {
      const result = addCatalogExercise(store.getSnapshot(), ref, makeUid, { allowDuplicate });
      if (result.status === 'duplicate') return { status: 'duplicate' };
      if (result.status !== 'added') return { status: 'invalid' };
      return { status: 'added', commit: () => store.update(() => result.draft) };
    },
    confirmDuplicate: deps.confirmDuplicate,
  });
}

/** Inclusão no treino em andamento. `edit` é o `editLive` (marca a sessão para sincronizar). */
export function addExerciseToSession(deps: {
  getSession: () => LiveSession | null;
  edit: (change: (session: LiveSession) => LiveSession) => void;
  origin: CatalogOrigin;
  draftEditingId: () => string | null;
  ref: CatalogExerciseRef;
  makeUid: UidFactory;
  confirmDuplicate: () => boolean;
}): AddOutcome {
  const { origin, ref, makeUid } = deps;
  return performCatalogAdd({
    check: () =>
      checkContext(origin, 'session', {
        draftEditingId: deps.draftEditingId(),
        liveLocalId: deps.getSession()?.localId ?? null,
      }),
    attempt: (allowDuplicate) => {
      const current = deps.getSession();
      if (!current) return { status: 'invalid' };
      const result = addCatalogExerciseToSession(current, ref, makeUid, { allowDuplicate });
      if (result.status === 'duplicate') return { status: 'duplicate' };
      return { status: 'added', commit: () => deps.edit(() => result.session) };
    },
    confirmDuplicate: deps.confirmDuplicate,
  });
}

export type AddClickResult =
  | { status: 'ignored' }
  | { status: 'done'; outcome: AddOutcome; returnTo: string | null };

/**
 * Clique em "+ Adicionar": trava contra clique duplo, inclui pelo destino EFETIVO e, só depois
 * de gravado, navega para o caminho fixo de retorno. Sem inclusão (cancelada, inválida,
 * contexto divergente) solta a trava e não navega; no catálogo independente fica na página.
 */
export function handleAddClick(input: {
  guard: ClickGuard;
  origin: CatalogOrigin;
  target: CatalogTarget;
  add: (target: CatalogTarget) => AddOutcome;
  navigate: (path: string) => void;
}): AddClickResult {
  const { guard, origin, target } = input;
  if (!guard.tryEnter(NAVIGATION_HOLD_MS)) return { status: 'ignored' };
  const outcome = input.add(target);
  if (outcome.status !== 'added') {
    guard.release();
    return { status: 'done', outcome, returnTo: null };
  }
  const returnTo = returnPathAfterAdd(origin, target);
  if (returnTo === null) {
    guard.hold(STAY_HOLD_MS);
  } else {
    input.navigate(returnTo);
  }
  return { status: 'done', outcome, returnTo };
}
