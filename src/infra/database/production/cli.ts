import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';

import { KNOWN_MIGRATION_NAMES } from './known-migrations';
import { runProdCommand } from './runner';
import { openSession } from './session';
import { GuardError, devIdentityFromDotEnv } from './target';

/*
 * Entrada de `npm run db:prod:migrate` e `npm run db:prod:catalog` (depois de `npm run build`).
 * O ambiente é copiado ANTES de qualquer outra coisa e o `.env` nunca é carregado: o destino
 * vem só das variáveis deste terminal. O `.env` é lido apenas para recusar o banco local.
 */
const env = { ...process.env };

function readDotEnv(): string | null {
  try {
    return readFileSync(resolve(process.cwd(), '.env'), 'utf8');
  } catch {
    return null;
  }
}

async function prompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } catch {
    return '';
  } finally {
    rl.close();
  }
}

runProdCommand({
  argv: process.argv.slice(2),
  env,
  devIdentity: devIdentityFromDotEnv(readDotEnv()),
  knownMigrations: KNOWN_MIGRATION_NAMES,
  readFile: (path) => readFileSync(resolve(process.cwd(), path)),
  connect: (connection) => openSession(connection),
  prompt,
  log: (line) => console.log(line),
})
  .then(() => {
    process.exitCode = 0;
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      error instanceof GuardError ? `ABORTADO: ${message}` : `ERRO: ${message}`,
    );
    process.exitCode = 1;
  });
