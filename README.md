# MultiStream relay

Servidor pequeno que recebe o que a aplicação de computador MultiStream não consegue receber: os webhooks do Kick e o TikTok LIVE. Depois entrega tudo à aplicação de cada pessoa por WebSocket. Guarda também os segredos das apps do Kick e da Google, para não irem no instalador.

## Publicação

Cada alteração é testada. **O que chega ao `main` e passa nos testes vai para o Fly.io automaticamente** ([workflow](.github/workflows/ci-deploy.yml)).

Só é preciso preparar isto uma vez, no terminal, com o [`fly`](https://fly.io/docs/flyctl/install/) instalado e depois de `fly auth login`:

```powershell
fly apps create multistream-relay-ttd
fly volumes create relay_data --app multistream-relay-ttd --region iad --size 1
fly secrets set --app multistream-relay-ttd PUBLIC_URL=https://multistream-relay-ttd.fly.dev KICK_CLIENT_ID=... KICK_CLIENT_SECRET=... DATA_KEY=...
fly tokens create deploy --app multistream-relay-ttd
```

Guarda o resultado do último comando como segredo do repositório, sem o colar em mais lado nenhum:

```powershell
gh secret set FLY_API_TOKEN --repo Gutelvam/chatServer
```

Para gerar a `DATA_KEY`:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Enquanto `FLY_API_TOKEN` não existir, os testes correm e a publicação é ignorada com um aviso. Depois de o criar, publica em **Actions > CI and deploy > Run workflow**.

**Este repositório é público:** nunca coloques segredos nos ficheiros. Vivem nos segredos do Fly.io e do GitHub.

A criação da app no Kick e os limites de cada plataforma estão em `docs/platform-apps.md`, no repositório da aplicação.

## Valores

| Nome | Obrigatório | O que é |
|---|---|---|
| `PUBLIC_URL` | Sim | O endereço público, sem `/` no fim |
| `DATA_KEY` | Sim | 32 bytes em hexadecimal, que cifram os logins guardados |
| `DATA_DIR` | Não | Onde guardar os dados. Por omissão, `/data` |
| `KICK_CLIENT_ID`, `KICK_CLIENT_SECRET` | Para o Kick | A app criada no Kick |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Para o YouTube | A app criada na Google. O `scripts/move-google-secret.ps1` do repositório da aplicação coloca-os aqui. É o cliente usado pelas apps que não dizem qual usam |
| `GOOGLE_CLIENT_ID_2`, `GOOGLE_CLIENT_SECRET_2` | Opcional | Um segundo cliente da Google, para mudar de cliente sem desligar ninguém: as apps que enviam `client_id` igual a este usam-no |
| `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET` | Para o login com o TikTok | A app no TikTok for Developers (Login Kit for Desktop). É a usada pelas apps que não dizem qual usam |
| `TIKTOK_CLIENT_KEY_2`, `TIKTOK_CLIENT_SECRET_2` | Opcional | Uma segunda app do TikTok (por exemplo sandbox e produção ao mesmo tempo): as apps que enviam `client_key` igual a esta usam-na |
| `TIKTOK_ENABLED` | Para o TikTok | `1` para ligar. Sem isto, a biblioteca não oficial nem é carregada |
| `TIKTOK_MAX_ROOMS` | Não | Canais do TikTok ao mesmo tempo. Por omissão, 20 |
| `TIKTOK_SIGN_API_KEY` | Não | Chave do serviço de assinaturas |
| `EZS_ENV` | Não | Ambiente dos tokens de acesso do EZ Stream aceites no socket da app do "Meu Lume". Por omissão, `prod` |
| `EZS_KEYS_URL` | Não | Onde buscar as chaves públicas de acesso (de hora a hora e quando aparece um `kid` novo, no máximo 1 vez por minuto). Por omissão, `https://api.ezstreams.pro/v1/keys`. Vazio = só as chaves fixas em `src/lume/ezs-keys.json` |
| `LUME_ORIGINS` | Não | Origens das páginas do "Meu Lume", separadas por vírgula. Por omissão, `https://ezstreams.pro,https://preview.ezstreams.pages.dev` |
| `LUME_DEV` | Não | `1` só em desenvolvimento: aceita `http://localhost:4321` e tira o `Secure` dos cookies quando `PUBLIC_URL` é localhost |
| `LUME_DEV_JWKS` | Não | Desenvolvimento: ficheiro com chaves públicas de teste (o `npm run fake-app` escreve-o). Recusado sem `LUME_DEV=1` e `PUBLIC_URL` localhost |

## Endereços

| Pedido | Para quê |
|---|---|
| `GET /health` | Verificar se está de pé |
| `GET /kick/login?state&return[&code_challenge]` | Começar o login. `return` só aceita `http://127.0.0.1:<porta>/`. `code_challenge` (opcional, S256 base64url) obriga o `claim` a trazer o `code_verifier` |
| `GET /kick/callback` | Regresso do Kick |
| `POST /kick/claim` | A aplicação troca o código de uso único (2 min) pela sessão (`{code, code_verifier?}`). Sessões sem uso por 90 dias expiram |
| `POST /kick/webhook` | Eventos do Kick |
| `POST /kick/chat` | Enviar uma mensagem no próprio canal, com a sessão (`{content, as?}`). Com `as: "bot"` sai como a conta bot da app do Kick (`type: "bot"` da API oficial); se o Kick recusar ou não a entregar, sai como a pessoa. Sem `as`, sai como a pessoa (apps antigas). A resposta diz `sent_as`: `bot` ou `user` |
| `DELETE /kick/session` | Terminar sessão |
| `POST /google/token` | Troca o código do login da Google por tokens, juntando o segredo. Não guarda nada |
| `POST /google/refresh` | Renova o acesso ao YouTube, da mesma forma |
| `POST /tiktok/token` | Troca o código do login do TikTok por tokens, juntando o segredo (`{code, code_verifier, redirect_uri, client_key?}`). Devolve só `access_token`, `expires_in`, `refresh_token`, `refresh_expires_in` e `open_id`. Não guarda nada |
| `POST /tiktok/refresh` | Renova o acesso ao TikTok (`{refresh_token, client_key?}`) |
| `POST /tiktok/revoke` | Termina o login no TikTok (`{token, client_key?}`) |
| WS `/kick/stream` | Mensagens e eventos da conta, com a sessão |
| WS `/tiktok/stream?username=` | Mensagens e eventos de um canal do TikTok |
| `/lume/v1/*` | "Meu Lume", a página do viewer do Cem Nomes. Contrato: `openspec/changes/add-viewer-panel/design.md` no repositório da aplicação. HTTP para as páginas (CORS + cookie `ezs_lume`), WS `/lume/v1/app` (app do streamer, token de acesso EZ Stream) e WS `/lume/v1/socket` (páginas). Dados em `${DATA_DIR}/lume.db` (node:sqlite), 90 dias |

## Bot do chat

As mensagens que a aplicação envia no Kick (respostas a comandos, agradecimentos, a mensagem de divulgação) saem como a conta bot da app do Kick, usando a sessão de quem fez login e `type: "bot"` em `POST /public/v1/chat`. O Kick ignora o canal pedido nesse caso e publica sempre no canal dono da sessão, por isso a mensagem só pode ir para o canal de quem a envia. O login já pede `chat:write`, que cobre as duas formas: ninguém precisa de entrar outra vez.

## "Meu Lume" em local

```powershell
$env:PORT=8787; $env:PUBLIC_URL='http://localhost:8787'; $env:DATA_DIR='.data'; $env:DATA_KEY=('ab'*32)
$env:LUME_DEV='1'; $env:LUME_DEV_JWKS='.data/dev-jwks.json'; node src/index.js
npm run fake-app -- --relay http://localhost:8787          # --live false para testar live_closed
npm run fake-page -- --viewer twitch/40213377 --unlock     # depois: claim <código> twitch 40213377 no fake-app
```

Um desbloqueio vale só no canal onde o código foi escrito (`UNLOCK_SCOPE` em `src/lume/hub.js`).

## Testes

```
npm ci
npm test
```

Correm contra simuladores, sem internet nem contas.

`test/frames.json` é o formato das mensagens. A aplicação tem uma cópia em `crates/ms-chat/tests/relay_frames.json`: **ao mudar o formato, muda as duas**.
