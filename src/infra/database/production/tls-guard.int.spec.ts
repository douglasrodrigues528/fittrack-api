import {
  TEST_CA,
  startFakePgServer,
  type FakePgServer,
} from '../../../../test/support/fake-pg-tls-server';
import { GuardError } from './target';
import {
  assertSecureSocket,
  createTlsVerifiedClient,
  type TlsInfo,
  type TlsVerifiedClientOptions,
} from './tls-guard';

/*
 * Integração offline: cliente `pg` real + servidor PostgreSQL falso com TLS em 127.0.0.1,
 * usando só os certificados de teste de test/fixtures/tls. Nada sai da máquina.
 */

/* eslint-disable @typescript-eslint/no-require-imports */
const { Pool } = require('pg') as {
  Pool: new (config: object) => {
    connect(): Promise<{ release(): void; tlsInfo?: TlsInfo | null }>;
    end(): Promise<void>;
    on(event: string, listener: (...args: unknown[]) => void): void;
  };
};
/* eslint-enable @typescript-eslint/no-require-imports */

type VerifiedClient = {
  tlsInfo: TlsInfo | null;
  connect(callback?: (error?: Error) => void): Promise<void> | void;
  query(sql: string): Promise<{ rows: unknown[] }>;
  end(): Promise<void>;
};

const trusted = () => ({ rejectUnauthorized: true, ca: TEST_CA() });

function config(server: FakePgServer, ssl: unknown = trusted()) {
  return {
    host: 'localhost',
    port: server.port,
    user: 'tester',
    password: 'senha-de-teste',
    database: 'fittrack_tls_test',
    ssl,
    connectionTimeoutMillis: 5_000,
  };
}

function newClient(
  server: FakePgServer,
  ssl?: unknown,
  options?: TlsVerifiedClientOptions,
): VerifiedClient {
  const Client = createTlsVerifiedClient(options);
  return new Client(config(server, ssl)) as unknown as VerifiedClient;
}

function connectWithCallback(
  client: VerifiedClient,
): Promise<Error | undefined> {
  return new Promise((resolve) => {
    const returned = client.connect((error) => resolve(error));
    expect(returned).toBeUndefined();
  });
}

const failingVerifier = () => {
  throw new GuardError('socket reprovado (teste)');
};

let server: FakePgServer;
afterEach(async () => {
  await server?.close();
});

describe('TlsVerifiedClient com servidor TLS local', () => {
  describe('modo Promise', () => {
    it('socket criptografado e certificado autorizado: conecta e registra o TLS', async () => {
      server = await startFakePgServer();
      const verified: TlsInfo[] = [];
      const client = newClient(server, undefined, {
        onVerified: (info) => verified.push(info),
      });
      await expect(client.connect()).resolves.toBeUndefined();
      expect(client.tlsInfo?.protocol).toMatch(/^TLSv1\.[23]$/);
      expect(client.tlsInfo?.cipher).toBeTruthy();
      expect(verified).toEqual([client.tlsInfo]);
      expect(server.tlsHandshakes).toBe(1);
      await client.query('SELECT version()');
      expect(server.queries).toEqual(['SELECT version()']);
      await client.end();
    });

    it('certificado não confiável: rejeita no handshake, sem startup nem query', async () => {
      server = await startFakePgServer();
      const client = newClient(server, { rejectUnauthorized: true });
      await expect(client.connect()).rejects.toThrow(
        /certificate|UNABLE_TO_VERIFY/i,
      );
      expect(client.tlsInfo).toBeNull();
      expect(server.startups).toBe(0);
      expect(server.queries).toEqual([]);
    });

    it('hostname inválido: rejeita (o Node confere o hostname com rejectUnauthorized)', async () => {
      server = await startFakePgServer({ certificate: 'outro-host' });
      const client = newClient(server);
      await expect(client.connect()).rejects.toThrow(
        /Hostname\/IP does not match|altnames/i,
      );
      expect(server.startups).toBe(0);
      expect(server.queries).toEqual([]);
    });

    it('servidor sem SSL (responde N): rejeita, nada em texto puro', async () => {
      server = await startFakePgServer({ acceptSsl: false });
      const client = newClient(server);
      await expect(client.connect()).rejects.toThrow(/does not support SSL/i);
      expect(server.tlsHandshakes).toBe(0);
      expect(server.startups).toBe(0);
    });

    it('configuração SSL fraca: recusa antes de abrir o socket', async () => {
      server = await startFakePgServer();
      for (const ssl of [false, { rejectUnauthorized: false }, true]) {
        const client = newClient(server, ssl);
        await expect(client.connect()).rejects.toThrow(GuardError);
      }
      const custom = newClient(server, {
        ...trusted(),
        checkServerIdentity: () => undefined,
      });
      await expect(custom.connect()).rejects.toThrow(/checkServerIdentity/);
      expect(server.connections).toBe(0);
    });

    it('socket reprovado depois do handshake: encerra a conexão e não permite queries', async () => {
      server = await startFakePgServer();
      const client = newClient(server, undefined, { verify: failingVerifier });
      await expect(client.connect()).rejects.toThrow(/socket reprovado/);
      expect(client.tlsInfo).toBeNull();
      expect(server.terminations).toBe(1);
      await expect(client.query('SELECT 1')).rejects.toThrow();
      expect(server.queries).toEqual([]);
    });
  });

  describe('modo callback', () => {
    it('sucesso: chama o callback sem erro, depois de verificar o socket', async () => {
      server = await startFakePgServer();
      const client = newClient(server);
      await expect(connectWithCallback(client)).resolves.toBeUndefined();
      expect(client.tlsInfo?.protocol).toMatch(/^TLSv1\.[23]$/);
      await client.end();
    });

    it('certificado não confiável: callback recebe o erro', async () => {
      server = await startFakePgServer();
      const client = newClient(server, { rejectUnauthorized: true });
      const error = await connectWithCallback(client);
      expect(error?.message).toMatch(/certificate|UNABLE_TO_VERIFY/i);
      expect(server.queries).toEqual([]);
    });

    it('socket reprovado: callback recebe o GuardError e a conexão é encerrada', async () => {
      server = await startFakePgServer();
      const client = newClient(server, undefined, { verify: failingVerifier });
      const error = await connectWithCallback(client);
      expect(error).toBeInstanceOf(GuardError);
      expect(server.terminations).toBe(1);
      expect(server.queries).toEqual([]);
    });

    it('configuração SSL fraca: callback recebe o erro sem abrir socket', async () => {
      server = await startFakePgServer();
      const client = newClient(server, false);
      expect(await connectWithCallback(client)).toBeInstanceOf(GuardError);
      expect(server.connections).toBe(0);
    });
  });

  describe('pool do pg (como o TypeORM usa via extra.Client)', () => {
    it('todas as conexões criadas pelo pool são verificadas', async () => {
      server = await startFakePgServer();
      const verified: TlsInfo[] = [];
      const pool = new Pool({
        ...config(server),
        max: 3,
        Client: createTlsVerifiedClient({
          onVerified: (info) => verified.push(info),
        }),
      });
      const clients = await Promise.all([
        pool.connect(),
        pool.connect(),
        pool.connect(),
      ]);
      expect(server.connections).toBe(3);
      expect(server.tlsHandshakes).toBe(3);
      expect(verified).toHaveLength(3);
      for (const client of clients) {
        expect(client.tlsInfo?.protocol).toMatch(/^TLSv1\.[23]$/);
        client.release();
      }
      await pool.end();
    });

    it('certificado não confiável: nenhuma conexão do pool é entregue', async () => {
      server = await startFakePgServer();
      const pool = new Pool({
        ...config(server, { rejectUnauthorized: true }),
        max: 3,
        Client: createTlsVerifiedClient(),
      });
      const results = await Promise.allSettled([
        pool.connect(),
        pool.connect(),
        pool.connect(),
      ]);
      expect(results.every((r) => r.status === 'rejected')).toBe(true);
      expect(server.startups).toBe(0);
      expect(server.queries).toEqual([]);
      await pool.end();
    });

    it('socket reprovado: o pool recebe o erro e cada conexão é encerrada', async () => {
      server = await startFakePgServer();
      const pool = new Pool({
        ...config(server),
        max: 2,
        Client: createTlsVerifiedClient({ verify: failingVerifier }),
      });
      const results = await Promise.allSettled([
        pool.connect(),
        pool.connect(),
      ]);
      expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
      expect(server.terminations).toBe(2);
      expect(server.queries).toEqual([]);
      await pool.end();
    });
  });

  it('assertSecureSocket aprova o socket TLS real do pg', async () => {
    server = await startFakePgServer();
    let seen: TlsInfo | null = null;
    const client = newClient(server, undefined, {
      verify: (stream, host) => {
        expect(host).toBe('localhost');
        seen = assertSecureSocket(stream, host);
        return seen;
      },
    });
    await client.connect();
    expect(seen).not.toBeNull();
    await client.end();
  });
});
