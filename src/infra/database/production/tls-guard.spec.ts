import { Socket } from 'node:net';
import * as tls from 'node:tls';

import { GuardError } from './target';
import { assertSecureSocket, assertStrictSslConfig } from './tls-guard';

const HOST = 'ep-x.us-east-1.aws.neon.tech';

interface FakeTls {
  encrypted?: boolean;
  authorized?: boolean;
  authorizationError?: Error | null;
  protocol?: string | null;
  cipher?: string;
  certificate?: Partial<tls.PeerCertificate>;
}

/** Um `tls.TLSSocket` de mentira (sem rede), com os campos que a verificação lê. */
function fakeTlsSocket(overrides: FakeTls = {}): tls.TLSSocket {
  const socket = Object.create(tls.TLSSocket.prototype) as tls.TLSSocket;
  const values = {
    encrypted: true,
    authorized: true,
    authorizationError: null,
    protocol: 'TLSv1.3',
    cipher: 'TLS_AES_256_GCM_SHA384',
    certificate: {
      subject: { CN: HOST } as tls.Certificate,
      subjectaltname: `DNS:${HOST}`,
    },
    ...overrides,
  };
  Object.defineProperties(socket, {
    encrypted: { value: values.encrypted },
    authorized: { value: values.authorized },
    authorizationError: { value: values.authorizationError },
    getProtocol: { value: () => values.protocol },
    getCipher: { value: () => ({ name: values.cipher }) },
    getPeerCertificate: { value: () => values.certificate },
  });
  return socket;
}

describe('assertSecureSocket (TLS no socket do cliente)', () => {
  it('socket criptografado, certificado autorizado e hostname correto: aprova', () => {
    expect(assertSecureSocket(fakeTlsSocket(), HOST)).toEqual({
      protocol: 'TLSv1.3',
      cipher: 'TLS_AES_256_GCM_SHA384',
    });
    expect(
      assertSecureSocket(fakeTlsSocket({ protocol: 'TLSv1.2' }), HOST).protocol,
    ).toBe('TLSv1.2');
  });

  it('certificado curinga do domínio: aprova', () => {
    const socket = fakeTlsSocket({
      certificate: {
        subject: { CN: '*.us-east-1.aws.neon.tech' },
        subjectaltname: 'DNS:*.us-east-1.aws.neon.tech',
      },
    });
    expect(() => assertSecureSocket(socket, HOST)).not.toThrow();
  });

  it('socket sem criptografia (net.Socket comum): recusa', () => {
    expect(() => assertSecureSocket(new Socket(), HOST)).toThrow(
      /não tem socket TLS/,
    );
  });

  it('TLSSocket com encrypted diferente de true: recusa', () => {
    expect(() =>
      assertSecureSocket(fakeTlsSocket({ encrypted: false }), HOST),
    ).toThrow(/não está criptografado/);
  });

  it('certificado não autorizado: recusa e mostra o motivo', () => {
    const socket = fakeTlsSocket({
      authorized: false,
      authorizationError: new Error('SELF_SIGNED_CERT_IN_CHAIN'),
    });
    expect(() => assertSecureSocket(socket, HOST)).toThrow(
      /não foi validado \(Error: SELF_SIGNED_CERT_IN_CHAIN\)/,
    );
  });

  it('hostname inválido (certificado de outro host): recusa', () => {
    const socket = fakeTlsSocket({
      certificate: {
        subject: { CN: 'outro.test' },
        subjectaltname: 'DNS:outro.test',
      },
    });
    expect(() => assertSecureSocket(socket, HOST)).toThrow(
      new RegExp(`não vale para ${HOST.replace(/\./g, '\\.')}`),
    );
  });

  it('servidor sem certificado: recusa', () => {
    expect(() =>
      assertSecureSocket(fakeTlsSocket({ certificate: {} }), HOST),
    ).toThrow(/não apresentou certificado/);
  });

  it('ausência de socket TLS (undefined ou null): recusa', () => {
    expect(() => assertSecureSocket(undefined, HOST)).toThrow(
      /não tem socket TLS/,
    );
    expect(() => assertSecureSocket(null, HOST)).toThrow(/não tem socket TLS/);
  });

  it('protocolo antigo ou desconhecido: recusa', () => {
    for (const protocol of ['TLSv1.1', 'TLSv1', 'SSLv3', null]) {
      expect(() =>
        assertSecureSocket(fakeTlsSocket({ protocol }), HOST),
      ).toThrow(/Protocolo TLS não aceito/);
    }
  });

  it('todas as recusas são GuardError', () => {
    expect(() => assertSecureSocket(undefined, HOST)).toThrow(GuardError);
  });
});

describe('assertStrictSslConfig (validação do certificado mantida)', () => {
  it('aceita { rejectUnauthorized: true } (com ou sem CA própria)', () => {
    expect(() =>
      assertStrictSslConfig({ rejectUnauthorized: true }),
    ).not.toThrow();
    expect(() =>
      assertStrictSslConfig({ rejectUnauthorized: true, ca: 'PEM' }),
    ).not.toThrow();
  });

  it('recusa SSL desligado, true solto ou rejectUnauthorized diferente de true', () => {
    for (const ssl of [false, undefined, null, true, 'require', {}]) {
      expect(() => assertStrictSslConfig(ssl)).toThrow(GuardError);
    }
    expect(() => assertStrictSslConfig({ rejectUnauthorized: false })).toThrow(
      /rejectUnauthorized precisa ser true/,
    );
  });

  it('recusa checkServerIdentity personalizado (pularia o hostname)', () => {
    expect(() =>
      assertStrictSslConfig({
        rejectUnauthorized: true,
        checkServerIdentity: () => undefined,
      }),
    ).toThrow(/checkServerIdentity personalizado/);
  });
});
