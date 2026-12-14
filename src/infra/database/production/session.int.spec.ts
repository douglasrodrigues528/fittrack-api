import {
  TEST_CA,
  startFakePgServer,
  type FakePgServer,
} from '../../../../test/support/fake-pg-tls-server';
import {
  resolveConnection,
  type ResolvedConnection,
} from '../connection-options';
import { KNOWN_MIGRATION_NAMES } from './known-migrations';
import { runProdCommand, type RunnerDeps } from './runner';
import { openSession, type OpenSessionOptions } from './session';
import { GuardError } from './target';
import { assertSecureSocket } from './tls-guard';

/*
 * Integração offline com o DataSource REAL do TypeORM e o servidor PostgreSQL falso com TLS
 * (127.0.0.1, certificados de teste). Prova que toda conexão aberta pelos comandos
 * db:prod:* passa pela verificação do socket e que, se ela falhar, nada é consultado nem
 * escrito.
 */

const DATABASE = 'fittrack_tls_test';
const WRITE_SQL = /^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE)\b/i;

let server: FakePgServer;
afterEach(async () => {
  await server?.close();
});

function url(port: number) {
  return `postgresql://tester:senha-de-teste@localhost:${port}/${DATABASE}?sslmode=require`;
}

/** Igual à produção, mas confiando na CA de teste (rejectUnauthorized continua true). */
function withTestCa(connection: ResolvedConnection): ResolvedConnection {
  if (!connection.ssl) return connection;
  return {
    ...connection,
    ssl: { ...connection.ssl, ca: TEST_CA() } as ResolvedConnection['ssl'],
  };
}

function connectionFor(port: number) {
  return withTestCa(resolveConnection({ DATABASE_URL: url(port) }));
}

const waitForSocketsToClose = () =>
  new Promise((resolve) => setTimeout(resolve, 300));

function command(
  argv: string[],
  sessionOptions: OpenSessionOptions = {},
  caTrusted = true,
) {
  const lines: string[] = [];
  const prompts: string[] = [];
  const deps: RunnerDeps = {
    argv: [...argv, '--allow-local-test'],
    env: { DATABASE_URL: url(server.port), CONFIRM_DB_HOST: 'localhost' },
    devIdentity: { host: null, database: null },
    knownMigrations: KNOWN_MIGRATION_NAMES,
    readFile: () => {
      throw new Error('não usado');
    },
    connect: (connection) =>
      openSession(
        caTrusted ? withTestCa(connection) : connection,
        sessionOptions,
      ),
    prompt: (question) => {
      prompts.push(question);
      return Promise.resolve('APLICAR');
    },
    log: (line) => lines.push(line),
  };
  return { deps, lines, prompts };
}

describe('openSession (DataSource real do TypeORM + TLS verificado)', () => {
  it('conecta e informa o TLS verificado; todas as conexões do pool passam pela verificação', async () => {
    server = await startFakePgServer();
    const session = await openSession(connectionFor(server.port));
    try {
      expect(session.tls()?.protocol).toMatch(/^TLSv1\.[23]$/);
      // Duas transações ao mesmo tempo obrigam o pool (max 2) a abrir outra conexão.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const first = session.inspect(async (query) => {
        await query('SELECT version()');
        await gate;
      });
      const second = session.inspect((query) => query('SELECT version()'));
      await second;
      release();
      await first;
      expect(server.connections).toBe(2);
      expect(session.tls()?.verifiedConnections).toBe(server.connections);
    } finally {
      await session.close();
    }
  });

  it('certificado não confiável: o DataSource não inicializa e nenhuma query é enviada', async () => {
    server = await startFakePgServer();
    await expect(
      openSession(resolveConnection({ DATABASE_URL: url(server.port) })),
    ).rejects.toThrow(/certificate|UNABLE_TO_VERIFY/i);
    expect(server.startups).toBe(0);
    expect(server.queries).toEqual([]);
  });

  it('socket reprovado: o DataSource não inicializa e a conexão é encerrada', async () => {
    server = await startFakePgServer();
    await expect(
      openSession(connectionFor(server.port), {
        verifySocket: () => {
          throw new GuardError('socket reprovado (teste)');
        },
      }),
    ).rejects.toThrow(/socket reprovado/);
    expect(server.terminations).toBe(1);
    expect(server.queries).toEqual([]);
  });

  it('runMigrations() abre conexão nova pelo mesmo cliente verificado: reprovada, nenhuma migration roda', async () => {
    server = await startFakePgServer();
    let allow = true;
    const session = await openSession(connectionFor(server.port), {
      verifySocket: (stream, host) => {
        if (!allow) throw new GuardError('socket reprovado (teste)');
        return assertSecureSocket(stream, host);
      },
    });
    try {
      // Derruba as conexões abertas: o pool precisa abrir uma nova para as migrations.
      allow = false;
      server.dropConnections();
      await waitForSocketsToClose();
      const queriesBefore = server.queries.length;
      const connectionsBefore = server.connections;

      await expect(session.runMigrations()).rejects.toThrow(/socket reprovado/);

      expect(server.connections).toBeGreaterThan(connectionsBefore);
      expect(server.queries.slice(queriesBefore)).toEqual([]);
      expect(server.queries.some((sql) => WRITE_SQL.test(sql))).toBe(false);
    } finally {
      await session.close().catch(() => undefined);
    }
  });
});

describe('db:prod:migrate de ponta a ponta (servidor TLS local)', () => {
  it('pg_stat_ssl = false não bloqueia quando o socket TLS foi aprovado (dry-run)', async () => {
    server = await startFakePgServer({ backendSsl: false });
    const { deps, lines, prompts } = command(['migrate']);
    await runProdCommand(deps);
    const output = lines.join('\n');
    expect(output).toMatch(
      /TLS do cliente: verificado · TLSv1\.[23] · .+ · certificado e hostname validados/,
    );
    expect(output).toContain('pg_stat_ssl (diagnóstico do backend): não');
    expect(output).toContain(
      `Migrations pendentes: ${KNOWN_MIGRATION_NAMES.join(', ')}`,
    );
    expect(output).toContain(
      'Simulação concluída: nenhuma alteração foi feita.',
    );
    expect(output).not.toContain('senha-de-teste');
    expect(prompts).toEqual([]);
    expect(server.queries.some((sql) => WRITE_SQL.test(sql))).toBe(false);
    expect(server.queries).toContain('BEGIN TRANSACTION READ ONLY');
  });

  it('--apply com certificado não confiável: aborta sem pedir confirmação, sem migrations nem escrita', async () => {
    server = await startFakePgServer();
    const { deps, prompts } = command(['migrate', '--apply'], {}, false);
    await expect(runProdCommand(deps)).rejects.toThrow(
      /certificate|UNABLE_TO_VERIFY/i,
    );
    expect(prompts).toEqual([]);
    expect(server.startups).toBe(0);
    expect(server.queries).toEqual([]);
  });

  it('--apply com socket reprovado: aborta sem pedir confirmação, sem migrations nem escrita', async () => {
    server = await startFakePgServer();
    const { deps, prompts } = command(['migrate', '--apply'], {
      verifySocket: () => {
        throw new GuardError('socket reprovado (teste)');
      },
    });
    await expect(runProdCommand(deps)).rejects.toThrow(/socket reprovado/);
    expect(prompts).toEqual([]);
    expect(server.queries).toEqual([]);
  });

  it('hostname inválido: aborta antes de qualquer query', async () => {
    server = await startFakePgServer({ certificate: 'outro-host' });
    const { deps, prompts } = command(['migrate', '--apply']);
    await expect(runProdCommand(deps)).rejects.toThrow(
      /Hostname\/IP does not match|altnames/i,
    );
    expect(prompts).toEqual([]);
    expect(server.queries).toEqual([]);
  });
});
