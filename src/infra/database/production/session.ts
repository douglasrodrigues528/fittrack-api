import { DataSource, type QueryRunner } from 'typeorm';

import {
  typeOrmConnectionOptions,
  type ResolvedConnection,
} from '../connection-options';
import { KNOWN_MIGRATIONS } from './known-migrations';
import { MIGRATIONS_TABLE } from './migration-state';
import type { DbSession, TlsSummary } from './runner';
import { createTlsVerifiedClient, type TlsInfo } from './tls-guard';

export interface OpenSessionOptions {
  /** Substitui a verificação do socket (só em testes). */
  verifySocket?: (stream: unknown, host: string) => TlsInfo;
}

/**
 * Abre a conexão dos comandos `db:prod:*`. Com SSL exigido, o pool usa um cliente `pg` que
 * só fica disponível depois de o socket TLS ser aprovado (tls-guard.ts): isso vale para
 * todas as conexões, inclusive as que o TypeORM abre em `runMigrations()`.
 */
export async function openSession(
  connection: ResolvedConnection,
  options: OpenSessionOptions = {},
): Promise<DbSession> {
  const base = typeOrmConnectionOptions(connection);
  let verified: TlsInfo | null = null;
  let verifiedConnections = 0;

  const extra: Record<string, unknown> = {
    ...base.extra,
    max: 2,
    connectionTimeoutMillis: 20_000,
  };
  if (connection.sslRequired) {
    extra.Client = createTlsVerifiedClient({
      verify: options.verifySocket,
      onVerified: (info) => {
        verified = info;
        verifiedConnections += 1;
      },
    });
  }

  const dataSource = new DataSource({
    type: 'postgres',
    ...base,
    extra,
    entities: [],
    migrations: KNOWN_MIGRATIONS,
    migrationsTableName: MIGRATIONS_TABLE,
    synchronize: false,
    logging: false,
  });
  await dataSource.initialize();

  const withRunner = async <T>(
    begin: string,
    fn: (
      query: (sql: string, params?: unknown[]) => Promise<any[]>,
    ) => Promise<T>,
  ): Promise<T> => {
    const runner: QueryRunner = dataSource.createQueryRunner();
    await runner.connect();
    try {
      await runner.query(begin);
      const result = await fn(
        (sql, params) => runner.query(sql, params) as Promise<any[]>,
      );
      await runner.query('COMMIT');
      return result;
    } catch (error) {
      await runner.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      await runner.release();
    }
  };

  return {
    tls: (): TlsSummary | null =>
      verified ? { ...verified, verifiedConnections } : null,
    inspect: (fn) => withRunner('BEGIN TRANSACTION READ ONLY', fn),
    write: (fn) => withRunner('BEGIN', fn),
    async runMigrations() {
      const executed = await dataSource.runMigrations({ transaction: 'all' });
      return executed.map((migration) => migration.name);
    },
    close: () => dataSource.destroy(),
  };
}
