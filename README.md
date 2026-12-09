# Tile Jumper — versão Vercel + Turso

Backend serverless (Node) na **Vercel** com banco **Turso** (SQLite na nuvem, plano grátis).
Os painéis (`/admin`, `/gerente`, `/afiliado`) e a API são os mesmos de antes.

## O que mudou em relação à versão com servidor fixo
- `server.js` virou `app.js` + `api/index.js` (função da Vercel). `npm start` ainda sobe um servidor local (`dev.js`).
- SQLite em arquivo → **Turso** (`db.js`). O SQL é o mesmo; só ficou assíncrono.
- Comprovantes (imagens) agora ficam **no banco** (tabela `receipt_blobs`), não em disco.
- Limite de tentativas (login etc.) agora fica no banco, valendo para todas as instâncias.
- Notificações push e comunicados continuam depois da resposta com `waitUntil`.
  Comunicados repetidos: quantidade × intervalo no máximo ~50 s.
- As páginas ficam em `views/` (a Vercel não serve disco como o servidor antigo).

## Passo a passo
1. **Turso**: crie conta em turso.tech → crie um banco → copie a *Database URL* (`libsql://...`)
   e gere um *Auth Token*. (Dica: escolha a região mais perto da região da Vercel; padrão `iad1` = Virgínia.)
   As tabelas são criadas sozinhas no primeiro acesso.
2. **GitHub**: suba esta pasta (sem `node_modules`).
3. **Vercel**: *Add New → Project* → importe o repositório (Framework: **Other**).
   Em *Environment Variables* coloque pelo menos:
   `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`
   (veja `.env.example`). Faça o deploy.
4. Abra `https://SEU-PROJETO.vercel.app/healthz` (deve responder `{"ok":true}`), depois `/admin`.
5. Em `/admin → Configurações` (ou por variável) coloque as chaves BunnyPay/KirvusPay.
   Os webhooks usam `PUBLIC_URL` — se não definir, usa o domínio de produção da Vercel.

## Teste local
```
npm install
ADMIN_EMAIL=voce@x.com ADMIN_PASSWORD=senha-longa npm start   # usa ./data/local.db
```
