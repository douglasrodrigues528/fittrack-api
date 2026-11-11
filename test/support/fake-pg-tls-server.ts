import { readFileSync } from 'node:fs';
import * as net from 'node:net';
import { join } from 'node:path';
import * as tls from 'node:tls';

/*
 * Servidor PostgreSQL FALSO, só para testes offline da verificação TLS do cliente.
 * Escuta em 127.0.0.1, responde ao SSLRequest, faz o handshake TLS com os certificados
 * de teste (test/fixtures/tls) e implementa o mínimo do protocolo: AuthenticationOk,
 * ReadyForQuery e respostas prontas para as consultas simples ('Q') dos comandos.
 * Não executa SQL nenhum: só registra o que recebeu.
 */

export const TLS_FIXTURES = join(__dirname, '..', 'fixtures', 'tls');
export const fixture = (name: string) =>
  readFileSync(join(TLS_FIXTURES, name), 'utf8');

export const TEST_CA = () => fixture('test-only-ca.crt');

export interface FakePgOptions {
  /** Certificado apresentado: `localhost` (correto) ou `outro-host` (hostname divergente). */
  certificate?: 'localhost' | 'outro-host';
  /** `false` responde 'N' ao SSLRequest (servidor sem SSL). */
  acceptSsl?: boolean;
  /** Valor de `pg_stat_ssl.ssl` devolvido na consulta de estado (diagnóstico). */
  backendSsl?: boolean;
}

export interface FakePgServer {
  port: number;
  /** Conexões TCP recebidas. */
  connections: number;
  /** Handshakes TLS concluídos do lado do servidor. */
  tlsHandshakes: number;
  /** Mensagens de inicialização (startup) recebidas, já dentro do TLS. */
  startups: number;
  /** Texto de cada consulta simples ('Q') recebida. */
  queries: string[];
  /** Mensagens de protocolo estendido (Parse/Bind/Execute) recebidas. */
  extendedMessages: number;
  /** Conexões encerradas pelo cliente com Terminate ('X'). */
  terminations: number;
  /** Derruba as conexões abertas (o pool terá de abrir conexões novas). */
  dropConnections(): void;
  close(): Promise<void>;
}

const SSL_REQUEST_CODE = 80877103;
const TEXT = 25;
const BOOL = 16;

function message(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, 'ascii');
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

const cstring = (value: string) => Buffer.from(`${value}\0`, 'utf8');
const int16 = (value: number) => {
  const b = Buffer.alloc(2);
  b.writeInt16BE(value);
  return b;
};
const int32 = (value: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(value);
  return b;
};

const authenticationOk = () => message('R', int32(0));
const readyForQuery = () => message('Z', Buffer.from('I'));
const commandComplete = (tag: string) => message('C', cstring(tag));

function rows(columns: [string, number][], values: (string | null)[][]) {
  const description = message(
    'T',
    Buffer.concat([
      int16(columns.length),
      ...columns.map(([name, type]) =>
        Buffer.concat([
          cstring(name),
          int32(0),
          int16(0),
          int32(type),
          int16(-1),
          int32(-1),
          int16(0),
        ]),
      ),
    ]),
  );
  const data = values.map((row) =>
    message(
      'D',
      Buffer.concat([
        int16(row.length),
        ...row.map((value) =>
          value === null
            ? int32(-1)
            : Buffer.concat([
                int32(Buffer.byteLength(value)),
                Buffer.from(value),
              ]),
        ),
      ]),
    ),
  );
  return Buffer.concat([
    description,
    ...data,
    commandComplete(`SELECT ${values.length}`),
  ]);
}

function answer(sql: string, backendSsl: boolean): Buffer {
  const version = 'PostgreSQL 18.0 (servidor falso de teste), 64-bit';
  if (/current_user/.test(sql)) {
    return rows(
      [
        ['database', TEXT],
        ['user', TEXT],
        ['ssl', BOOL],
        ['version', TEXT],
      ],
      [['fittrack_tls_test', 'tester', backendSsl ? 't' : 'f', version]],
    );
  }
  if (/SELECT version\(\)/.test(sql))
    return rows([['version', TEXT]], [[version]]);
  if (/current_database\(\)/.test(sql))
    return rows([['current_database', TEXT]], [['fittrack_tls_test']]);
  if (/current_schema\(\)/.test(sql))
    return rows([['current_schema', TEXT]], [['public']]);
  if (/information_schema\.tables/.test(sql))
    return rows([['table_name', TEXT]], []);
  const tag = sql.trim().split(/\s+/)[0].toUpperCase();
  return commandComplete(
    tag === 'BEGIN' || tag === 'COMMIT' || tag === 'ROLLBACK'
      ? tag
      : 'SELECT 0',
  );
}

export async function startFakePgServer(
  options: FakePgOptions = {},
): Promise<FakePgServer> {
  const certificate = options.certificate ?? 'localhost';
  const secureContext = tls.createSecureContext({
    cert: fixture(`test-only-${certificate}.crt`),
    key: fixture(`test-only-${certificate}.key`),
  });
  const sockets = new Set<net.Socket>();

  const state = {
    port: 0,
    connections: 0,
    tlsHandshakes: 0,
    startups: 0,
    queries: [] as string[],
    extendedMessages: 0,
    terminations: 0,
  };

  const speakProtocol = (socket: tls.TLSSocket) => {
    let buffer = Buffer.alloc(0);
    let started = false;
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (!started) {
          if (buffer.length < 4) return;
          const length = buffer.readInt32BE(0);
          if (buffer.length < length) return;
          buffer = buffer.subarray(length);
          started = true;
          state.startups += 1;
          socket.write(Buffer.concat([authenticationOk(), readyForQuery()]));
          continue;
        }
        if (buffer.length < 5) return;
        const type = String.fromCharCode(buffer[0]);
        const length = buffer.readInt32BE(1);
        if (buffer.length < length + 1) return;
        const body = buffer.subarray(5, length + 1);
        buffer = buffer.subarray(length + 1);
        if (type === 'Q') {
          const sql = body.subarray(0, body.length - 1).toString('utf8');
          state.queries.push(sql);
          socket.write(
            Buffer.concat([
              answer(sql, options.backendSsl ?? false),
              readyForQuery(),
            ]),
          );
        } else if (type === 'X') {
          state.terminations += 1;
          socket.end();
          return;
        } else if ('PBDES'.includes(type)) {
          state.extendedMessages += 1;
        }
      }
    });
  };

  const server = net.createServer((raw) => {
    state.connections += 1;
    sockets.add(raw);
    raw.on('close', () => sockets.delete(raw));
    raw.on('error', () => undefined);
    raw.once('data', (chunk: Buffer) => {
      const isSslRequest =
        chunk.length >= 8 && chunk.readInt32BE(4) === SSL_REQUEST_CODE;
      if (!isSslRequest || options.acceptSsl === false) {
        raw.write('N');
        // Um servidor real seguiria sem TLS; aqui só registra e não responde mais nada.
        return;
      }
      raw.write('S');
      const secure = new tls.TLSSocket(raw, { isServer: true, secureContext });
      secure.on('error', () => undefined);
      secure.on('secure', () => {
        state.tlsHandshakes += 1;
      });
      speakProtocol(secure);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  state.port = (server.address() as net.AddressInfo).port;

  return Object.assign(state, {
    dropConnections: () => {
      for (const socket of sockets) socket.destroy();
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  });
}
