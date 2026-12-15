'use client';

import { useSyncExternalStore } from 'react';
import {
  convertedSessionsKey,
  createRoutineSourceStores,
  finishedFreeKey,
  routineSourceKey,
  type RoutineSource,
} from './session-to-routine';
import { getBrowserStorage, getBrowserUserKey } from './use-workout-draft';

/** Origem do rascunho de rotina pendente e treinos já convertidos (por usuário, neste aparelho). */
export const routineSourceStores = createRoutineSourceStores(getBrowserStorage(), getBrowserUserKey);

function subscribe(listener: () => void): () => void {
  const { sources, converted, finishedFree } = routineSourceStores;
  const unsubscribers = [sources, converted, finishedFree].map((store) => store.subscribe(listener));
  const onStorage = (event: StorageEvent) => {
    const userKey = getBrowserUserKey();
    if (event.key === null || event.key === routineSourceKey(userKey)) sources.refreshFromStorage();
    if (event.key === null || event.key === convertedSessionsKey(userKey)) converted.refreshFromStorage();
    if (event.key === null || event.key === finishedFreeKey(userKey)) finishedFree.refreshFromStorage();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    unsubscribers.forEach((unsubscribe) => unsubscribe());
    window.removeEventListener('storage', onStorage);
  };
}

/** Treino livre que este aparelho acabou de finalizar (cartão de conversão no histórico). */
export function useFinishedFreeSession(): string | null {
  const { finishedFree } = routineSourceStores;
  return useSyncExternalStore(subscribe, finishedFree.getSnapshot, finishedFree.getServerSnapshot);
}

/** Origem do rascunho atual (aviso no formulário da rotina). */
export function useRoutineSource(): RoutineSource | null {
  const { sources } = routineSourceStores;
  return useSyncExternalStore(subscribe, sources.getSnapshot, sources.getServerSnapshot);
}
