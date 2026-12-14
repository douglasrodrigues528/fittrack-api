# Certificados de TESTE — não são de produção

Estes arquivos existem **só** para os testes offline da verificação TLS dos comandos
`db:prod:*` (`src/infra/database/production/*.int.spec.ts`). Eles **não** dão acesso a nada,
**não** devem ser usados em nenhum servidor e **não** têm relação com o Neon nem com
qualquer ambiente real.

| Arquivo | O que é |
|---|---|
| `test-only-ca.crt` | CA de teste ("FitTrack TEST-ONLY CA (NAO E DE PRODUCAO)"). A chave privada desta CA foi descartada depois de assinar os certificados abaixo. |
| `test-only-localhost.crt` / `.key` | Certificado de servidor para `localhost` e `127.0.0.1`, assinado pela CA de teste. |
| `test-only-outro-host.crt` / `.key` | Certificado de servidor para `outro.test`, assinado pela CA de teste (usado para provar a recusa por hostname divergente). |

Validade: até 2126. Gerados com OpenSSL 3.2.4 (RSA 2048, SHA-256).
