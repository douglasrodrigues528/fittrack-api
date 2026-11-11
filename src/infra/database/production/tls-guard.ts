import * as tls from 'node:tls';

import { GuardError } from './target';

/*
 * Verificação do TLS no LADO DO CLIENTE (Node.js), no socket que a biblioteca `pg` usa.
 *
 * `pg_stat_ssl` mostra o SSL da conexão que chega ao processo do PostgreSQL. Com um proxy
 * na frente (caso do Neon), essa conexão pode não ser a do cliente: a hipótese, ainda sem
 * confirmação documental, é que o TLS do cliente termina no proxy. Por isso `pg_stat_ssl`
 * é só diagnóstico, e a prova do TLS é o próprio socket do cliente, verificado aqui.
 */

export interface TlsInfo {
  protocol: string;
  cipher: string;
}

const ALLOWED_PROTOCOLS = new Set(['TLSv1.2', 'TLSv1.3']);

/**
 * Aprova o socket só se: for TLS e estiver criptografado, o certificado do servidor tiver
 * sido validado pela cadeia de confiança, o certificado valer para `host` e o protocolo for
 * TLS 1.2 ou 1.3. Qualquer outra situação lança `GuardError`.
 */
export function assertSecureSocket(stream: unknown, host: string): TlsInfo {
  if (!(stream instanceof tls.TLSSocket)) {
    throw new GuardError(
      'A conexão do cliente não tem socket TLS. Comando interrompido.',
    );
  }
  if (stream.encrypted !== true) {
    throw new GuardError(
      'O socket do cliente não está criptografado. Comando interrompido.',
    );
  }
  if (stream.authorized !== true) {
    const reason = stream.authorizationError
      ? String(stream.authorizationError)
      : 'motivo não informado';
    throw new GuardError(
      `O certificado do servidor não foi validado (${reason}). Comando interrompido.`,
    );
  }
  const certificate = stream.getPeerCertificate();
  if (!certificate || Object.keys(certificate).length === 0) {
    throw new GuardError(
      'O servidor não apresentou certificado. Comando interrompido.',
    );
  }
  const identityError = tls.checkServerIdentity(host, certificate);
  if (identityError) {
    throw new GuardError(
      `O certificado do servidor não vale para ${host} (${identityError.message}). Comando interrompido.`,
    );
  }
  const protocol = stream.getProtocol();
  if (!protocol || !ALLOWED_PROTOCOLS.has(protocol)) {
    throw new GuardError(
      `Protocolo TLS não aceito: ${protocol ?? 'desconhecido'} (exigido TLS 1.2 ou 1.3). Comando interrompido.`,
    );
  }
  return { protocol, cipher: stream.getCipher()?.name ?? 'desconhecida' };
}

/**
 * A configuração SSL entregue ao `pg` precisa manter a validação: objeto com
 * `rejectUnauthorized: true` e sem `checkServerIdentity` próprio (que poderia pular a
 * conferência do hostname).
 */
export function assertStrictSslConfig(ssl: unknown): void {
  if (typeof ssl !== 'object' || ssl === null) {
    throw new GuardError(
      'SSL não configurado para esta conexão. Comando interrompido.',
    );
  }
  const options = ssl as Record<string, unknown>;
  if (options.rejectUnauthorized !== true) {
    throw new GuardError(
      'rejectUnauthorized precisa ser true: o certificado do servidor tem de ser validado.',
    );
  }
  if ('checkServerIdentity' in options) {
    throw new GuardError(
      'checkServerIdentity personalizado não é aceito: o hostname do servidor tem de ser validado.',
    );
  }
}

/* ---------- Cliente `pg` que só fica disponível depois do socket aprovado ---------- */

type ConnectCallback = (error?: Error) => void;

/** O mínimo do `pg.Client` usado aqui (o projeto não depende de @types/pg). */
interface PgClientLike {
  host: string;
  connection: { stream: unknown };
  connectionParameters: { ssl: unknown };
  /** Sem callback devolve Promise; com callback devolve void (como o `pg`). */
  connect(callback?: ConnectCallback): Promise<void> | void;
  end(): Promise<void>;
}
type PgClientConstructor = new (config?: object) => PgClientLike;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Client: PgClient } = require('pg') as { Client: PgClientConstructor };

export interface TlsVerifiedClientOptions {
  /** Chamado a cada conexão aprovada (para o resumo exibido pelo comando). */
  onVerified?: (info: TlsInfo, host: string) => void;
  /** Substitui a verificação do socket (só em testes). */
  verify?: (stream: unknown, host: string) => TlsInfo;
}

/**
 * Subclasse de `pg.Client` para `extra.Client` do TypeORM (repassado ao pool do `pg`):
 * TODA conexão do pool, inclusive as abertas por `runMigrations()`, passa por aqui.
 *
 * `connect()` (Promise ou callback) só termina com sucesso depois de `assertSecureSocket`.
 * Se a configuração SSL estiver fraca, recusa antes de abrir o socket; se o socket for
 * reprovado, encerra a conexão e devolve o erro. Em nenhum dos casos uma query chega a ser
 * enviada: o pool e o TypeORM só usam o cliente depois que `connect()` termina bem.
 *
 * Por que não `extra.onConnect` do pg-pool (avaliado com pg 8.22 / pg-pool 3.14):
 * - Segurança equivalente, não maior: os dois rodam antes de o cliente ir para o pool, os
 *   dois encerram o cliente reprovado e os dois leem o mesmo `client.connection.stream`.
 * - O `onConnect` só roda depois do socket aberto e do login feito; esta classe recusa a
 *   configuração SSL fraca ANTES de abrir o socket.
 * - Vale só para clientes criados pelo pool; esta classe também protege um `Client` avulso.
 * - A documentação do `onConnect` não diz em que versão ele surgiu, e o package.json aceita
 *   `pg ^8.20.0`. Numa versão sem ele, a opção seria ignorada em silêncio. A opção `Client`
 *   do pool existe há muito mais tempo (pg-pool README).
 * (Em qualquer caso, o runner aborta se nenhuma conexão foi verificada: `session.tls()`.)
 */
export function createTlsVerifiedClient(
  options: TlsVerifiedClientOptions = {},
): PgClientConstructor {
  const verify = options.verify ?? assertSecureSocket;

  return class TlsVerifiedClient extends PgClient {
    tlsInfo: TlsInfo | null = null;

    connect(callback?: ConnectCallback): Promise<void> | void {
      const run = async (): Promise<void> => {
        assertStrictSslConfig(this.connectionParameters.ssl);
        await super.connect();
        let info: TlsInfo;
        try {
          info = verify(this.connection.stream, this.host);
        } catch (error) {
          await this.end().catch(() => undefined);
          throw error;
        }
        this.tlsInfo = info;
        options.onVerified?.(info, this.host);
      };
      if (typeof callback === 'function') {
        run().then(
          () => callback(),
          (error: Error) => callback(error),
        );
        return;
      }
      return run();
    }
  };
}
