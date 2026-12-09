'use strict';
/* Tile Jumper — backend. Node >= 22.13, zero dependências (usa node:sqlite).
   Regra de ouro: o navegador NUNCA decide saldo. Tudo que vale dinheiro é
   calculado e gravado aqui, num ledger (livro-razão) append-only. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { q, qa, run, tx, dbReady } = require('./db');   // Turso (libSQL); ver db.js

const PORT = +process.env.PORT || 3000;
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const BET_MIN = +process.env.BET_MIN_CENTS || 200, BET_MAX = +process.env.BET_MAX_CENTS || 5000, BET_UNIT = +process.env.BET_UNIT_CENTS || 100;   // aposta mínima/máxima e a base do multiplicador (prêmio = pontos × aposta ÷ BET_UNIT)
const DAILY_CAP = +process.env.DAILY_CAP_CENTS || 3000;   // máx. que um jogador ganha por 24h
const DEP_MIN = +process.env.DEPOSIT_MIN_CENTS || 500, DEP_MAX = +process.env.DEPOSIT_MAX_CENTS || 100000;   // depósito mínimo/máximo (centavos)
const BUNNY_BASE = (process.env.BUNNY_BASE || 'https://app.bunnypag.com/api/v1').replace(/\/+$/, '');   // BunnyPay: depósitos (valores em REAIS na API; aqui tudo em centavos)
const KIRVUS_BASE = (process.env.KIRVUS_BASE || 'https://app.kirvuspayv2.com.br/gateway/v1').replace(/\/+$/, '');   // valores em centavos
const DAY = 864e5, TZ_OFFSET = 3 * 36e5;                  // Brasil: UTC-3

const MIG = [];   // migrações do esquema: rodam uma vez por versão (ver db.js → dbReady)
const db = { exec: sql => { MIG.push(sql); } };
db.exec(`
PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL UNIQUE,
  pass_hash TEXT NOT NULL, pass_salt TEXT NOT NULL, created_at INTEGER NOT NULL, best INTEGER NOT NULL DEFAULT 0,
  skin_sel TEXT NOT NULL DEFAULT 'w');
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ledger(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), amount INTEGER NOT NULL,
  kind TEXT NOT NULL, ref TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(kind, ref));
CREATE INDEX IF NOT EXISTS ix_ledger_user ON ledger(user_id, created_at);
CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), started_at INTEGER NOT NULL,
  finished_at INTEGER, difficulty TEXT NOT NULL, landed INTEGER, perfects INTEGER, max_combo INTEGER, score INTEGER, level INTEGER,
  kept INTEGER, gain INTEGER, status TEXT NOT NULL DEFAULT 'open');
CREATE TABLE IF NOT EXISTS achievements(user_id INTEGER NOT NULL, ach_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(user_id, ach_id));
CREATE TABLE IF NOT EXISTS skins(user_id INTEGER NOT NULL, skin_id TEXT NOT NULL, PRIMARY KEY(user_id, skin_id));
CREATE TABLE IF NOT EXISTS withdrawals(id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), amount INTEGER NOT NULL,
  type TEXT NOT NULL, pix_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS visits(vid TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ix_visits_ts ON visits(ts);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS deposits(id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), amount INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', pg_status TEXT, pix_code TEXT, created_at INTEGER NOT NULL, paid_at INTEGER, checked_at INTEGER);
CREATE INDEX IF NOT EXISTS ix_deposits_pending ON deposits(status, created_at);
`);

try { db.exec('ALTER TABLE users ADD COLUMN email TEXT'); } catch (e) { /* coluna já existe */ }
for (const sql of ["ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'player'", 'ALTER TABLE users ADD COLUMN banned INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE withdrawals ADD COLUMN processed_by INTEGER', "ALTER TABLE deposits ADD COLUMN provider TEXT NOT NULL DEFAULT 'bunny'", 'ALTER TABLE users ADD COLUMN cpf TEXT', 'ALTER TABLE users ADD COLUMN ref_code TEXT', 'ALTER TABLE visits ADD COLUMN ref TEXT', 'ALTER TABLE deposits ADD COLUMN token TEXT', 'ALTER TABLE withdrawals ADD COLUMN payout_id TEXT', 'ALTER TABLE users ADD COLUMN demo INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE users ADD COLUMN demo_aff INTEGER', 'ALTER TABLE runs ADD COLUMN bet INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE deposits ADD COLUMN pg_id TEXT']) {
  try { db.exec(sql); } catch (e) { /* já existe */ }
}
db.exec(`
CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), file TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL, reviewed_by INTEGER, reviewed_at INTEGER, note TEXT);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, admin_id INTEGER NOT NULL, action TEXT NOT NULL, detail TEXT, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ix_deposits_token ON deposits(token);
CREATE INDEX IF NOT EXISTS ix_receipts_user ON receipts(user_id);
CREATE TABLE IF NOT EXISTS affiliates(id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, commission_bps INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1, created_by INTEGER, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS affiliate_payouts(id INTEGER PRIMARY KEY, affiliate_id INTEGER NOT NULL REFERENCES affiliates(id), amount INTEGER NOT NULL,
  note TEXT, admin_id INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ix_visits_ref ON visits(ref);
CREATE INDEX IF NOT EXISTS ix_users_ref ON users(ref_code);`);
for (const sql of ['ALTER TABLE affiliates ADD COLUMN manager_id INTEGER', 'ALTER TABLE affiliates ADD COLUMN email TEXT', 'ALTER TABLE affiliates ADD COLUMN pass_hash TEXT', 'ALTER TABLE affiliates ADD COLUMN pass_salt TEXT']) { try { db.exec(sql); } catch (e) { /* já existe */ } }
db.exec('CREATE TABLE IF NOT EXISTS push_subs(endpoint TEXT PRIMARY KEY, admin_id INTEGER NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL)');
db.exec('CREATE TABLE IF NOT EXISTS aff_sessions(token_hash TEXT PRIMARY KEY, affiliate_id INTEGER NOT NULL REFERENCES affiliates(id), created_at INTEGER NOT NULL)');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS ux_users_email ON users(email)');
db.exec('CREATE TABLE IF NOT EXISTS rl(k TEXT PRIMARY KEY, n INTEGER NOT NULL, reset INTEGER NOT NULL)');   // limite de tentativas (compartilhado entre instâncias)
db.exec('CREATE TABLE IF NOT EXISTS receipt_blobs(id TEXT PRIMARY KEY, mime TEXT NOT NULL, data BLOB NOT NULL)');   // comprovantes ficam no banco (a Vercel não tem disco)
const SCHEMA_V = '1';   // aumente ao adicionar migrações novas

/* ---------- regras do jogo (espelham o cliente, mas valem só aqui) ---------- */
const DIFFS = { normal: 1, hard: 1.2, very: 1.45, extreme: 1.7 };
const SKINS = { w: 0, c: 50, p: 120, g: 300 };   // centavos
const ACH = [
  { id: 'a1', c: 20, f: s => s.level >= 3 }, { id: 'a2', c: 60, f: s => s.level >= 6 },
  { id: 'a3', c: 30, f: s => s.maxCombo >= 10 }, { id: 'a4', c: 50, f: s => s.score >= 100 },
  { id: 'a5', c: 150, f: s => s.score >= 300 },
];
const lv = i => 1 + Math.floor(i / 10);
const beatOf = L => Math.max(0.17, 0.5 * Math.pow(0.88, L - 1));
const minDuration = (landed, diff) => { let t = 0; for (let i = 1; i <= landed; i++) t += beatOf(lv(i - 1)); return t / DIFFS[diff]; };

/* ---------- utilidades ---------- */
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
/* Trabalho em segundo plano que continua depois da resposta (na Vercel precisa de waitUntil) */
const bg = p => { p.catch(e => console.error('bg:', e && e.message)); try { require('@vercel/functions').waitUntil(p); } catch { /* fora da Vercel */ } return p; };
const now = () => Date.now();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const dayStart = ts => Math.floor((ts - TZ_OFFSET) / DAY) * DAY + TZ_OFFSET;
const balance = async uid => (await q('SELECT COALESCE(SUM(amount),0) b FROM ledger WHERE user_id=?', uid)).b;
const credit = async (uid, amount, kind, ref) => await run('INSERT INTO ledger(user_id,amount,kind,ref,created_at) VALUES(?,?,?,?,?)', uid, amount, kind, ref, now());
const int = (v, max) => { if (!Number.isInteger(v) || v < 0 || v > max) throw new HttpError(400, 'Dados inválidos.'); return v; };
const SC = new Map();   // cache curto das configurações (evita uma ida ao banco a cada chamada)
const getSetting = async (k, d) => {
  const c = SC.get(k); if (c && c.t > now()) return c.v === null ? d : c.v;
  const r = await q('SELECT value FROM settings WHERE key=?', k);
  SC.set(k, { v: r ? r.value : null, t: now() + 8000 });
  return r ? r.value : d;
};

/* ---------- PIX: BunnyPay (depósitos) e KirvusPay (saques) ---------- */
const intSetting = async (k, d) => { const v = parseInt(await getSetting(k, ''), 10); return Number.isFinite(v) ? v : d; };
const wdMin = async () => await intSetting('wd_min_cents', +process.env.WD_MIN_CENTS || 10000);     // saque mínimo (padrão R$ 100,00)
const wdMax = async () => await intSetting('wd_max_cents', +process.env.WD_MAX_CENTS || 50000);     // saque máximo (padrão R$ 500,00)
const bonusCents = async () => await intSetting('bonus_cents', +process.env.BONUS_CENTS || 2000);   // bônus do comprovante (padrão R$ 20,00)
const brl = c => 'R$ ' + (c / 100).toFixed(2).replace('.', ',');
const setSetting = async (k, v) => { SC.delete(k); const r = await run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', k, v); SC.delete(k); return r; };
const bunnyKey = async () => process.env.BUNNY_API_KEY || (await getSetting('bunny_key', ''));
const kirvusKey = async () => process.env.KIRVUS_API_KEY || (await getSetting('kirvus_key', ''));
const publicUrl = async () => (process.env.PUBLIC_URL || (await getSetting('public_url', '')) || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? 'https://' + process.env.VERCEL_PROJECT_PRODUCTION_URL : '')).replace(/\/+$/, '');
async function webhookSecret() { let v = await getSetting('webhook_secret', ''); if (!v) { v = crypto.randomBytes(24).toString('hex'); await setSetting('webhook_secret', v); } return v; }
async function kirvusCall(method, urlPath, body, extraHeaders) {
  const key = await kirvusKey();
  if (!key) throw new HttpError(503, 'Saque automático ainda não está disponível.');
  let r, j;
  try {
    r = await fetch(KIRVUS_BASE + urlPath, { method, headers: { 'Content-Type': 'application/json', 'X-API-Key': key, ...(extraHeaders || {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
    j = await r.json().catch(() => ({}));
  } catch (e) { console.error('KirvusPay indisponível:', e.message); throw new HttpError(502, 'Não foi possível falar com o provedor de PIX agora. Tente de novo.'); }
  if (!r.ok || j.success === false) {
    console.error('KirvusPay', r.status, urlPath, JSON.stringify(j).slice(0, 300));
    const err = new HttpError(502, r.status === 422 ? 'O banco recusou os dados do pagamento.' : 'Não foi possível completar a operação PIX agora. Tente de novo.');
    err.providerStatus = r.status; err.providerMsg = j.error || j.message || ''; throw err;
  }
  return j;
}
async function bunnyCall(urlPath, body) {   // POST com o header "Apikey" (docs: app.bunnypag.com/docs)
  const key = await bunnyKey();
  if (!key) throw new HttpError(503, 'Depósitos ainda não estão disponíveis.');
  let r, j;
  try {
    r = await fetch(BUNNY_BASE + urlPath, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', Apikey: key }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
    j = await r.json().catch(() => ({}));
  } catch (e) { console.error('BunnyPay indisponível:', e.message); throw new HttpError(502, 'Não foi possível falar com o provedor de PIX agora. Tente de novo.'); }
  if (!r.ok) {
    console.error('BunnyPay', r.status, urlPath, JSON.stringify(j).slice(0, 300));   // 400 parâmetro inválido (CPF) · 403 chave inválida/sem permissão · 503 adquirente fora
    const err = new HttpError(502, r.status === 400 ? 'O banco recusou os dados do pagamento. Confira o CPF.' : 'Não foi possível gerar o PIX agora. Tente de novo.');
    err.providerStatus = r.status; throw err;
  }
  return j;
}
function okCpf(c) {
  if (!/^\d{11}$/.test(c) || /^(\d)\1{10}$/.test(c)) return false;
  for (const n of [9, 10]) { let sum = 0; for (let i = 0; i < n; i++) sum += +c[i] * (n + 1 - i); if ((sum * 10 % 11) % 10 !== +c[n]) return false; }
  return true;
}
/* Só prêmios ganhos no jogo (menos saques) podem ser sacados; depósitos PIX não.
   Isso evita que o jogo vire "lavanderia" de PIX e protege contra estorno (MED). */
const withdrawable = async uid => Math.max(0, Math.min(await balance(uid), (await q("SELECT COALESCE(SUM(amount),0) s FROM ledger WHERE user_id=? AND kind IN ('run','bonus','wd','wd_refund')", uid)).s));



async function limit(key, max, windowMs) {   // contador no banco: vale para todas as instâncias da Vercel
  const t = now();
  const r = await q('INSERT INTO rl(k,n,reset) VALUES(?,1,?) ON CONFLICT(k) DO UPDATE SET n=CASE WHEN reset<? THEN 1 ELSE n+1 END, reset=CASE WHEN reset<? THEN ? ELSE reset END RETURNING n', key, t + windowMs, t, t, t + windowMs);
  if (r && r.n > max) throw new HttpError(429, 'Muitas tentativas. Aguarde um pouco.');
  if (Math.random() < 0.02) await run('DELETE FROM rl WHERE reset<?', t);
}

function hashPw(pw, salt) { return crypto.scryptSync(pw, salt, 64).toString('hex'); }
function okPhone(d) { return (d.length === 11 && d[2] === '9' || d.length === 10) && +d.slice(0, 2) >= 11; }
function okKey(t, k) {
  const d = k.replace(/\D/g, '');
  if (t === 'cpf') return d.length === 11;
  if (t === 'tel') return d.length === 10 || d.length === 11;
  if (t === 'email') return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(k) && k.length <= 120;
  if (t === 'rand') return k.length >= 32 && k.length <= 40;
  return false;
}

async function newSession(uid) {
  const token = crypto.randomBytes(32).toString('hex');
  await run('INSERT INTO sessions VALUES(?,?,?)', sha(token), uid, now());
  return token;
}
async function authUser(req) {
  const m = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '');
  if (!m) throw new HttpError(401, 'Faça login.');
  const u = await q(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.created_at>?`, sha(m[1]), now() - 90 * DAY);
  if (!u) throw new HttpError(401, 'Sessão expirada. Entre novamente.');
  if (u.banned) throw new HttpError(403, 'Conta suspensa. Fale com o suporte.');
  return u;
}
async function requireAdmin(req) {
  const u = await authUser(req);
  if (u.role !== 'admin' && u.role !== 'owner') throw new HttpError(403, 'Esta conta não é de administrador.');
  return u;
}

async function requireStaff(req) {   // admin, dono ou gerente (rotas de push e do painel do gerente)
  const u = await authUser(req);
  if (!['admin', 'owner', 'manager'].includes(u.role)) throw new HttpError(403, 'Esta conta não tem acesso ao painel.');
  return u;
}

async function me(u) {
  u = await q('SELECT * FROM users WHERE id=?', u.id);
  const ach = {}; (await qa('SELECT ach_id FROM achievements WHERE user_id=?', u.id)).forEach(a => ach[a.ach_id] = 1);
  return {
    user: { name: u.name, phone: u.phone, email: u.email, admin: u.role === 'admin' || u.role === 'owner', owner: u.role === 'owner', manager: u.role === 'manager', demo: !!u.demo }, balance: await balance(u.id), withdrawable: await withdrawable(u.id), best: u.best, hasCpf: !!u.cpf, cpfEnd: u.cpf ? u.cpf.slice(-2) : null, hasDeposit: !!(await q("SELECT 1 x FROM deposits WHERE user_id=? AND status IN ('paid','held')", u.id)), receipt: ((await q('SELECT status FROM receipts WHERE user_id=? ORDER BY created_at DESC LIMIT 1', u.id)) || {}).status || null, skinSel: u.skin_sel, ach,
    skins: ['w'].concat((await qa('SELECT skin_id FROM skins WHERE user_id=?', u.id)).map(s => s.skin_id)).filter((v, i, a) => a.indexOf(v) === i),
    withdrawals: await qa('SELECT id,amount amt,created_at ts,status st FROM withdrawals WHERE user_id=? ORDER BY created_at DESC LIMIT 20', u.id),
  };
}

/* Conta admin criada/atualizada no boot (ninguém consegue se cadastrar antes com este e-mail) */
async function seedAdmin() {
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) return;
  const stamp = sha(ADMIN_EMAIL + '\n' + ADMIN_PASSWORD), ex = await q('SELECT id FROM users WHERE email=?', ADMIN_EMAIL);
  if (ex && (await getSetting('admin_seed', '')) === stamp) return;   // só refaz o hash (scrypt) quando e-mail/senha do ambiente mudam
  const salt = crypto.randomBytes(16).toString('hex'), h = hashPw(ADMIN_PASSWORD, salt);
  if (ex) await run("UPDATE users SET pass_hash=?,pass_salt=?,role='owner' WHERE id=?", h, salt, ex.id);
  else await run("INSERT INTO users(name,phone,email,role,pass_hash,pass_salt,created_at) VALUES('Dono',?,?,'owner',?,?,?)", 'o' + crypto.randomBytes(8).toString('hex'), ADMIN_EMAIL, h, salt, now());
  await setSetting('admin_seed', stamp);
}
let _ready;
function ready() { return _ready || (_ready = (async () => { await dbReady(MIG, SCHEMA_V); await seedAdmin(); })().catch(e => { _ready = null; throw e; })); }
const affiliateCode = async c => { c = String(c || '').toLowerCase(); if (!/^[a-z0-9_-]{2,30}$/.test(c)) return null; const a = await q('SELECT code FROM affiliates WHERE code=? AND active=1', c); return a ? a.code : null; };
const okEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 120;

/* ---------- rotas públicas / jogador ---------- */
const routes = {
  'GET /api/config': async () => ({ difficulty: await getSetting('difficulty', 'normal'), min: await wdMin(), max: await wdMax(), depositsEnabled: !!(await bunnyKey()) && (await publicUrl()).startsWith('https://'), depMin: DEP_MIN, depMax: DEP_MAX, bonus: await bonusCents(), betMin: BET_MIN, betMax: BET_MAX, betUnit: BET_UNIT }),

  'POST /api/visit': async (req, b) => {
    await limit('visit:' + req.ip, 30, 6e4);
    if (typeof b.vid === 'string' && /^[\w-]{3,40}$/.test(b.vid)) await run('INSERT INTO visits(vid,ts,ref) VALUES(?,?,?)', b.vid, now(), await affiliateCode(b.ref));
    return { ok: true };
  },

  'POST /api/register': async (req, b) => {
    await limit('auth:' + req.ip, 10, 6e5);
    const name = String(b.name || '').trim().slice(0, 40), email = String(b.email || '').trim().toLowerCase(), phone = String(b.phone || '').replace(/\D/g, ''), pw = String(b.password || '');
    if (name.length < 2) throw new HttpError(400, 'Digite seu nome.');
    if (!okEmail(email) || email.endsWith('@demo.tilejumper.app')) throw new HttpError(400, 'E-mail inválido.');
    if (!okPhone(phone)) throw new HttpError(400, 'Telefone inválido. Use DDD + número.');
    if (pw.length < 6 || pw.length > 100) throw new HttpError(400, 'A senha deve ter pelo menos 6 caracteres.');
    const salt = crypto.randomBytes(16).toString('hex');
    let u;
    try { u = await tx(async () => { const r = await run('INSERT INTO users(name,phone,email,pass_hash,pass_salt,created_at,ref_code) VALUES(?,?,?,?,?,?,?)', name, phone, email, hashPw(pw, salt), salt, now(), await affiliateCode(b.ref)); return await q('SELECT * FROM users WHERE id=?', r.lastInsertRowid); }); }
    catch (e) { if (/UNIQUE/.test(e.message)) throw new HttpError(409, 'Este e-mail ou telefone já tem conta. Toque em "Já tenho conta".'); throw e; }
    return { token: await newSession(u.id), me: await me(u) };
  },

  'POST /api/login': async (req, b) => {
    const email = String(b.email || '').trim().toLowerCase(), phone = String(b.phone || '').replace(/\D/g, '');
    const idf = email || phone;
    await limit('auth:' + req.ip, 10, 6e5); await limit('login:' + idf, 5, 6e5);
    const u = idf && (await q(email ? 'SELECT * FROM users WHERE email=?' : 'SELECT * FROM users WHERE phone=?', idf));
    const ok = u && crypto.timingSafeEqual(Buffer.from(hashPw(String(b.password || ''), u.pass_salt), 'hex'), Buffer.from(u.pass_hash, 'hex'));
    if (!ok) throw new HttpError(401, 'E-mail ou senha incorretos.');
    if (u.banned) throw new HttpError(403, 'Conta suspensa. Fale com o suporte.');
    return { token: await newSession(u.id), me: await me(u) };
  },

  'POST /api/logout': async req => { const m = /^Bearer (\w+)$/.exec(req.headers.authorization || ''); if (m) await run('DELETE FROM sessions WHERE token_hash=?', sha(m[1])); return { ok: true }; },

  'GET /api/me': async req => await me(await authUser(req)),

  'POST /api/deposits': async (req, b) => {
    const u = await authUser(req); if (u.demo) throw new HttpError(403, 'Conta de demonstração: dinheiro fictício, sem depósito nem saque.'); await limit('dep:' + u.id, 5, 6e4);
    const amt = b.amount, given = String(b.cpf || '').replace(/\D/g, '');
    if (!Number.isInteger(amt) || amt < DEP_MIN || amt > DEP_MAX) throw new HttpError(400, `Depósito de ${brl(DEP_MIN)} a ${brl(DEP_MAX)}.`);
    if (given && !okCpf(given)) throw new HttpError(400, 'CPF inválido.');
    const cpf = given || u.cpf || '';   // a BunnyPay exige nome + CPF do pagador; pedimos o CPF só na 1ª vez e guardamos
    if (!cpf) throw new HttpError(400, 'Informe o CPF do pagador (só na primeira vez).');
    if (!(await publicUrl()).startsWith('https://')) throw new HttpError(503, 'Depósitos ainda não estão disponíveis.');   // o postback só aceita HTTPS público
    const tok = crypto.randomBytes(16).toString('hex'), depId = 'd' + crypto.randomBytes(8).toString('hex');
    const body = { nome: u.name, cpf, valor: Number((amt / 100).toFixed(2)), descricao: 'Deposito Tile Jumper',
      postback: (await publicUrl()) + '/api/bunny/webhook/' + (await webhookSecret()) + '/' + tok,
      device: ['android', 'ios', 'web'].includes(b.device) ? b.device : 'web' };
    let r;
    try { r = await bunnyCall('/cashin', body); }
    catch (e) {
      if (e.providerStatus === 400 && !given && u.cpf) { await run('UPDATE users SET cpf=NULL WHERE id=?', u.id); throw new HttpError(400, 'O banco recusou o CPF salvo. Informe o CPF do pagador.'); }
      throw e;
    }
    const pid = String(r.id || '');
    if (!pid || !r.pix) { console.error('BunnyPay resposta inesperada', JSON.stringify(r).slice(0, 300)); throw new HttpError(502, 'Não foi possível gerar o PIX agora. Tente de novo.'); }
    if (given && given !== u.cpf) await run('UPDATE users SET cpf=? WHERE id=?', given, u.id);   // só guarda depois que o banco aceitou
    await run("INSERT INTO deposits(id,user_id,amount,pix_code,created_at,provider,token,pg_id,pg_status) VALUES(?,?,?,?,?,'bunny',?,?,'PENDING')", depId, u.id, amt, String(r.pix), now(), tok, pid);
    bg(notifyPendingDepositor(u.id, amt));
    return { id: depId, pix: String(r.pix), amount: amt };
  },

  'GET /api/deposits/:id': async (req, b, p) => {
    const u = await authUser(req); await limit('depget:' + u.id, 40, 6e4);
    const d = await q('SELECT * FROM deposits WHERE id=? AND user_id=?', p.id, u.id);
    if (!d) throw new HttpError(404, 'Depósito não encontrado.');
    return { status: d.status, amount: d.amount, me: await me(u) };
  },

  /* Postback da BunnyPay: { event:'transaction.paid', transaction_id, status:'PAID', amount }.
     "amount" é o valor LÍQUIDO (já sem as taxas), então nunca é igual ao cobrado: creditamos o valor que NÓS pedimos
     (guardado no banco) e só desconfiamos se o líquido vier maior que o cobrado. A BunnyPay não assina o postback:
     a proteção é o segredo na URL + o token único deste depósito + o transaction_id idêntico ao que ela nos devolveu. */
  'POST /api/bunny/webhook/:secret/:tok': async (req, b, p) => {
    await limit('wh:' + req.ip, 120, 6e4);
    if (!crypto.timingSafeEqual(Buffer.from(sha(p.secret)), Buffer.from(sha(await webhookSecret())))) throw new HttpError(404, 'Não encontrado.');
    const d = await q("SELECT * FROM deposits WHERE token=? AND provider='bunny'", p.tok), st = String(b.status || '').toUpperCase();
    let first = null;
    if (d && d.pg_id && String(b.transaction_id || '') === d.pg_id) await tx(async () => {
      const cur = await q('SELECT * FROM deposits WHERE id=?', d.id);
      if (st === 'PAID' && cur.status === 'pending') {
        const net = Math.round(Number(b.amount) * 100);
        if (!(net > 0) || net > cur.amount) { await run("UPDATE deposits SET status='mismatch',pg_status='PAID' WHERE id=?", cur.id); console.error('Bunny: valor inesperado', cur.id, b.amount, cur.amount / 100); return; }
        await credit(cur.user_id, cur.amount, 'deposit', cur.id); await run("UPDATE deposits SET status='paid',pg_status='PAID',paid_at=? WHERE id=?", now(), cur.id);
        if ((await cnt("SELECT COUNT(*) n FROM deposits WHERE user_id=? AND status IN ('paid','held')", cur.user_id)) === 1) first = { uid: cur.user_id, amount: cur.amount };
      } else if (st === 'REVERSED' && cur.status === 'paid') {   // estorno/chargeback: tira do saldo (a doc não promete postback disto; tratamos se vier)
        await credit(cur.user_id, -cur.amount, 'deposit_hold', cur.id + ':' + st); await run("UPDATE deposits SET status='held',pg_status='REVERSED' WHERE id=?", cur.id);
      } else if (st === 'CANCELLED' && cur.status === 'pending') await run("UPDATE deposits SET status='cancelled',pg_status='CANCELLED' WHERE id=?", cur.id);
    });
    if (first) bg(notifyNewDepositor(first.uid, first.amount));   // fora da transação; não bloqueia a resposta
    return { ok: true };   // sempre 200 (a BunnyPay reenvia se não for 200)
  },

  'POST /api/pix/payout-webhook/:secret': async (req, b, p) => {   // resultado dos saques automáticos (payout_approved / payout_failed)
    await limit('wh:' + req.ip, 120, 6e4);
    if (!crypto.timingSafeEqual(Buffer.from(sha(p.secret)), Buffer.from(sha(await webhookSecret())))) throw new HttpError(404, 'Não encontrado.');
    const pid = b.data && b.data.payout_id;
    const w = pid && (await q("SELECT * FROM withdrawals WHERE payout_id=? AND status='sending'", String(pid)));
    if (w) await tx(async () => {
      if (b.event === 'payout_approved') await run("UPDATE withdrawals SET status='paid',updated_at=? WHERE id=? AND status='sending'", now(), w.id);
      else if (b.event === 'payout_failed') { await run("UPDATE withdrawals SET status='rejected',updated_at=? WHERE id=? AND status='sending'", now(), w.id); await credit(w.user_id, w.amount, 'wd_refund', w.id); }
    });
    return { ok: true };
  },

  'POST /api/runs/start': async (req, b) => {   // bet = 0 → partida GRÁTIS (treino: não mexe no saldo); bet > 0 → aposta debitada do saldo agora
    const u = await authUser(req); await limit('runs:' + u.id, 40, 6e4);
    const bet = b.bet === undefined ? 0 : b.bet;
    if (!Number.isInteger(bet) || bet < 0) throw new HttpError(400, 'Valor de aposta inválido.');
    if (bet > 0 && (bet < BET_MIN || bet > BET_MAX)) throw new HttpError(400, `A aposta deve ficar entre ${brl(BET_MIN)} e ${brl(BET_MAX)}.`);
    const id = crypto.randomUUID(), diff = await getSetting('difficulty', 'normal');
    await tx(async () => {
      if (bet > 0 && (await balance(u.id)) < bet) throw new HttpError(400, 'Saldo insuficiente para esta aposta. Deposite para apostar.');
      await run('INSERT INTO runs(id,user_id,started_at,difficulty,bet) VALUES(?,?,?,?,?)', id, u.id, now(), DIFFS[diff] ? diff : 'normal', bet);
      if (bet > 0) await credit(u.id, -bet, 'bet', id);
    });
    return { runId: id, difficulty: diff, bet, me: await me(u) };
  },

  'POST /api/runs/:id/finish': async (req, b, p) => {
    const u = await authUser(req);
    const landed = int(b.landed, 3000), perfects = int(b.perfects, 3000), maxCombo = int(b.maxCombo, 3000), kept = !!b.kept;
    const out = await tx(async () => {
      const r = await q('SELECT * FROM runs WHERE id=? AND user_id=?', p.id, u.id);
      if (!r || r.status !== 'open') throw new HttpError(409, 'Partida já encerrada ou inexistente.');
      const t = now(), elapsed = (t - r.started_at) / 1000;
      const score = landed + perfects, level = lv(landed);
      const plausible = perfects <= landed && maxCombo <= perfects && elapsed <= 7200 && elapsed + 0.5 >= 0.9 * minDuration(landed, r.difficulty);
      if (!plausible) {
        await run("UPDATE runs SET status='rejected',finished_at=?,landed=?,perfects=?,max_combo=?,kept=?,gain=0 WHERE id=?", t, landed, perfects, maxCombo, kept ? 1 : 0, r.id);
        return { rejected: true };   // a rejeição fica gravada; o erro é lançado fora da transação
      }
      // recompensa: SÓ em partida apostada. Partida grátis (bet = 0) é treino e nunca credita saldo nem conquistas.
      // prêmio = (1 por perfeito + 5×nível a cada nível) × aposta ÷ BET_UNIT, mais bônus fixos de conquistas novas
      const bet = r.bet || 0;
      let potential = 0, newAch = [];
      if (bet > 0) {
        let base = perfects; for (let L = 2; L <= level; L++) base += L * 5;
        const owned = new Set((await qa('SELECT ach_id FROM achievements WHERE user_id=?', u.id)).map(a => a.ach_id));
        newAch = ACH.filter(a => !owned.has(a.id) && a.f({ level, maxCombo, score }));
        potential = Math.floor(base * bet / BET_UNIT) + newAch.reduce((s, a) => s + a.c, 0);
      }
      let gain = 0;
      if (kept && bet > 0 && potential > 0) {
        const earned24 = (await q("SELECT COALESCE(SUM(amount),0) s FROM ledger WHERE user_id=? AND kind='run' AND created_at>?", u.id, t - DAY)).s;
        gain = Math.max(0, Math.min(potential, DAILY_CAP - earned24));
        if (gain > 0) await credit(u.id, gain, 'run', r.id);
        for (const a of newAch) await run('INSERT OR IGNORE INTO achievements VALUES(?,?,?)', u.id, a.id, t);
      }
      await run("UPDATE runs SET status='done',finished_at=?,landed=?,perfects=?,max_combo=?,score=?,level=?,kept=?,gain=? WHERE id=?", t, landed, perfects, maxCombo, score, level, kept ? 1 : 0, gain, r.id);
      if (score > u.best) await run('UPDATE users SET best=? WHERE id=?', score, u.id);
      return { gain, potential, bet, score, level, capped: kept && bet > 0 && gain < potential, me: await me(u) };
    });
    if (out.rejected) throw new HttpError(400, 'Partida inválida.');
    return out;
  },

  'POST /api/skins': async (req, b) => {
    const u = await authUser(req), id = String(b.id);
    if (!(id in SKINS)) throw new HttpError(400, 'Bola inexistente.');
    await tx(async () => {
      const owned = id === 'w' || (await q('SELECT 1 x FROM skins WHERE user_id=? AND skin_id=?', u.id, id));
      if (!owned) {
        const bal = await balance(u.id);
        if (bal < SKINS[id]) throw new HttpError(400, `Faltam R$ ${((SKINS[id] - bal) / 100).toFixed(2).replace('.', ',')} para esta bola.`);
        await credit(u.id, -SKINS[id], 'skin', u.id + ':' + id);
        await run('INSERT INTO skins VALUES(?,?)', u.id, id);
      }
      await run('UPDATE users SET skin_sel=? WHERE id=?', id, u.id);
    });
    return await me(u);
  },

  'POST /api/receipts': async (req, b) => {
    const u = await authUser(req); if (u.demo) throw new HttpError(403, 'Conta de demonstração: dinheiro fictício, sem depósito nem saque.'); await limit('rc:' + u.id, 5, 6e5);
    const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(b.image || ''));
    if (!m) throw new HttpError(400, 'Envie uma imagem JPG, PNG ou WebP.');
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length < 500 || buf.length > 2e6) throw new HttpError(400, 'Imagem inválida ou maior que 2 MB.');
    const okMagic = m[1] === 'jpeg' ? buf[0] === 0xff && buf[1] === 0xd8 : m[1] === 'png' ? buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) : buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP';
    if (!okMagic) throw new HttpError(400, 'O arquivo não é uma imagem válida.');
    if (!(await q("SELECT 1 x FROM deposits WHERE user_id=? AND status IN ('paid','held')", u.id))) throw new HttpError(400, 'O bônus vale para quem já tem um depósito confirmado.');
    if ((await q("SELECT 1 x FROM receipts WHERE user_id=? AND status IN ('pending','approved')", u.id))) throw new HttpError(409, 'Você já enviou um comprovante.');
    if ((await q('SELECT COUNT(*) n FROM receipts WHERE user_id=?', u.id)).n >= 3) throw new HttpError(429, 'Limite de envios atingido. Fale com o suporte.');
    const id = crypto.randomUUID(), file = id + '.' + (m[1] === 'jpeg' ? 'jpg' : m[1]);
    await tx(async () => {   // o comprovante fica no banco (a Vercel não tem disco)
      await run('INSERT INTO receipt_blobs(id,mime,data) VALUES(?,?,?)', id, 'image/' + m[1], buf);
      await run('INSERT INTO receipts(id,user_id,file,created_at) VALUES(?,?,?,?)', id, u.id, file, now());
    });
    return await me(u);
  },

  'POST /api/withdrawals': async (req, b) => {
    const u = await authUser(req); if (u.demo) throw new HttpError(403, 'Conta de demonstração: dinheiro fictício, sem depósito nem saque.'); await limit('wd:' + u.id, 5, 6e4);
    const amt = b.amount, type = String(b.type), key = String(b.key || '').trim();
    if (!Number.isInteger(amt) || amt < (await wdMin()) || amt > (await wdMax())) throw new HttpError(400, `Valor fora do limite (${brl(await wdMin())} a ${brl(await wdMax())}).`);
    if (!okKey(type, key)) throw new HttpError(400, 'Chave PIX inválida para o tipo escolhido.');
    const clean = type === 'cpf' || type === 'tel' ? key.replace(/\D/g, '') : key;
    await tx(async () => {
      if ((await balance(u.id)) < amt) throw new HttpError(400, 'Saldo insuficiente.');
      if ((await withdrawable(u.id)) < amt) throw new HttpError(400, `Só prêmios ganhos no jogo podem ser sacados. Disponível para saque: R$ ${((await withdrawable(u.id)) / 100).toFixed(2).replace('.', ',')}.`);
      if ((await q("SELECT 1 x FROM withdrawals WHERE user_id=? AND (status IN ('pending','sending') OR (status='paid' AND updated_at>?))", u.id, now() - DAY)))
        throw new HttpError(400, 'Você já tem um saque em análise ou fez um nas últimas 24h.');
      const id = 'w' + crypto.randomBytes(8).toString('hex');
      await run('INSERT INTO withdrawals(id,user_id,amount,type,pix_key,created_at,updated_at) VALUES(?,?,?,?,?,?,?)', id, u.id, amt, type, clean, now(), now());
      await credit(u.id, -amt, 'wd', id);   // reserva o valor na hora: não dá para gastar duas vezes
    });
    return await me(u);
  },
};

/* ---------- admin (vários administradores) ---------- */
const qs = req => new URL(req.url, 'http://x').searchParams;
const needOwner = req => { if (req.admin.role !== 'owner') throw new HttpError(403, 'Só o dono da conta pode fazer isso.'); };
const audit = async (req, action, detail) => await run('INSERT INTO audit(admin_id,action,detail,created_at) VALUES(?,?,?,?)', req.admin.id, action, String(detail).slice(0, 300), now());
const cnt = async (sql, ...a) => (await q(sql, ...a)).n;
const setPass = (pw) => { const salt = crypto.randomBytes(16).toString('hex'); return [hashPw(pw, salt), salt]; };

async function affiliateRows(managerId) {
  return (await qa(`SELECT a.id,a.code,a.name,a.email,a.manager_id,(SELECT name FROM users WHERE id=a.manager_id) managerName,a.commission_bps bps,a.active,a.created_at ts,
    (SELECT COUNT(*) FROM visits v WHERE v.ref=a.code) clicks,
    (SELECT COUNT(DISTINCT v.vid) FROM visits v WHERE v.ref=a.code) visitors,
    (SELECT COUNT(*) FROM users u WHERE u.ref_code=a.code) signups,
    (SELECT COUNT(DISTINCT d.user_id) FROM deposits d JOIN users u ON u.id=d.user_id WHERE u.ref_code=a.code AND d.status='paid') depositors,
    (SELECT COALESCE(SUM(d.amount),0) FROM deposits d JOIN users u ON u.id=d.user_id WHERE u.ref_code=a.code AND d.status='paid') deposited,
    (SELECT COALESCE(SUM(p.amount),0) FROM affiliate_payouts p WHERE p.affiliate_id=a.id) paidOut
    FROM affiliates a ORDER BY a.created_at DESC`)).map(r => { const commission = Math.floor(r.deposited * r.bps / 10000); return { ...r, commission, due: Math.max(0, commission - r.paidOut) }; }).filter(r => !managerId || r.manager_id === managerId);
}
const slug = t => String(t).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20);

const adminRoutes = {
  'GET /api/admin/affiliates': async () => ({ baseUrl: await publicUrl(), list: await affiliateRows() }),
  'POST /api/admin/affiliates': async (req, b) => {
    needOwner(req);
    const name = String(b.name || '').trim().slice(0, 40), pct = Number(b.commissionPct);
    if (name.length < 2) throw new HttpError(400, 'Digite o nome do afiliado.');
    if (!(pct >= 0 && pct <= 50)) throw new HttpError(400, 'Comissão deve ficar entre 0% e 50%.');
    let code = String(b.code || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 30);
    if (!code) code = (slug(name) || 'af') + '-' + crypto.randomBytes(2).toString('hex');
    if (code.length < 2) throw new HttpError(400, 'Código muito curto (mín. 2 caracteres).');
    if ((await q('SELECT 1 x FROM affiliates WHERE code=?', code))) throw new HttpError(409, 'Já existe um link com este código.');
    const em = String(b.email || '').trim().toLowerCase(), pw = String(b.password || '');
    if (em || pw) { if (!okEmail(em)) throw new HttpError(400, 'E-mail do afiliado inválido.'); if (pw.length < 8 || pw.length > 100) throw new HttpError(400, 'A senha do afiliado deve ter pelo menos 8 caracteres.'); if ((await q('SELECT 1 x FROM affiliates WHERE email=?', em))) throw new HttpError(409, 'Já existe afiliado com este e-mail.'); }
    const [ph, ps] = pw ? setPass(pw) : [null, null];
    const r = await run('INSERT INTO affiliates(code,name,commission_bps,created_by,created_at,email,pass_hash,pass_salt) VALUES(?,?,?,?,?,?,?,?)', code, name, Math.round(pct * 100), req.admin.id, now(), em || null, ph, ps);
    await audit(req, 'criou link de afiliado', `${name} (${code}) · ${pct}%`);
    return { id: Number(r.lastInsertRowid), code };
  },
  'POST /api/admin/affiliates/:id': async (req, b, p) => {
    needOwner(req);
    const a = await q('SELECT * FROM affiliates WHERE id=?', p.id);
    if (!a) throw new HttpError(404, 'Afiliado não encontrado.');
    if (b.commissionPct !== undefined) { const pct = Number(b.commissionPct); if (!(pct >= 0 && pct <= 50)) throw new HttpError(400, 'Comissão deve ficar entre 0% e 50%.'); await run('UPDATE affiliates SET commission_bps=? WHERE id=?', Math.round(pct * 100), a.id); }
    if (b.name !== undefined) { const n = String(b.name).trim().slice(0, 40); if (n.length < 2) throw new HttpError(400, 'Nome inválido.'); await run('UPDATE affiliates SET name=? WHERE id=?', n, a.id); }
    if (b.managerId !== undefined) {
      if (b.managerId === null) await run('UPDATE affiliates SET manager_id=NULL WHERE id=?', a.id);
      else { const g = await q("SELECT id,name FROM users WHERE id=? AND role='manager'", Number(b.managerId)); if (!g) throw new HttpError(404, 'Gerente não encontrado.'); await run('UPDATE affiliates SET manager_id=? WHERE id=?', g.id, a.id); await audit(req, 'ligou afiliado a gerente', `${a.name} → ${g.name}`); }
    }
    if (b.active !== undefined) await run('UPDATE affiliates SET active=? WHERE id=?', b.active ? 1 : 0, a.id);
    await audit(req, 'alterou afiliado', `${a.name} (${a.code})${b.active === undefined ? '' : b.active ? ' · reativado' : ' · pausado'}`);
    return { ok: true };
  },
  'POST /api/admin/affiliates/:id/login': async (req, b, p) => {   // define/troca e-mail e senha de acesso do afiliado
    needOwner(req);
    const a = await q('SELECT * FROM affiliates WHERE id=?', p.id), em = String(b.email || '').trim().toLowerCase(), pw = String(b.password || '');
    if (!a) throw new HttpError(404, 'Afiliado não encontrado.');
    if (!okEmail(em)) throw new HttpError(400, 'E-mail inválido.');
    if (pw.length < 8 || pw.length > 100) throw new HttpError(400, 'A senha deve ter pelo menos 8 caracteres.');
    if ((await q('SELECT 1 x FROM affiliates WHERE email=? AND id<>?', em, a.id))) throw new HttpError(409, 'Este e-mail já é de outro afiliado.');
    const [h, salt] = setPass(pw);
    await run('UPDATE affiliates SET email=?,pass_hash=?,pass_salt=? WHERE id=?', em, h, salt, a.id); await run('DELETE FROM aff_sessions WHERE affiliate_id=?', a.id);
    await audit(req, 'definiu acesso do afiliado', `${a.name} · ${em}`);
    return { ok: true };
  },
  'POST /api/admin/affiliates/:id/payout': async (req, b, p) => await tx(async () => {
    needOwner(req);
    const a = await q('SELECT * FROM affiliates WHERE id=?', p.id);
    if (!a) throw new HttpError(404, 'Afiliado não encontrado.');
    const row = (await affiliateRows()).find(r => r.id === a.id), amt = b.amount;
    if (!Number.isInteger(amt) || amt <= 0) throw new HttpError(400, 'Valor inválido.');
    if (amt > row.due) throw new HttpError(400, `O valor passa do que está a pagar (${brl(row.due)}).`);
    await run('INSERT INTO affiliate_payouts(affiliate_id,amount,note,admin_id,created_at) VALUES(?,?,?,?,?)', a.id, amt, String(b.note || '').slice(0, 200), req.admin.id, now());
    await audit(req, 'pagamento de comissão registrado', `${a.name} · ${brl(amt)}`);
    return { ok: true };
  }),
  'GET /api/admin/affiliates/:id/players': async (req, b, p) => {
    const a = await q('SELECT code FROM affiliates WHERE id=?', p.id);
    if (!a) throw new HttpError(404, 'Afiliado não encontrado.');
    return await qa(`SELECT u.name,u.email,u.phone,u.banned,u.created_at ts,
      COALESCE((SELECT SUM(amount) FROM deposits d WHERE d.user_id=u.id AND d.status='paid'),0) deposited
      FROM users u WHERE u.ref_code=? ORDER BY u.created_at DESC LIMIT 200`, a.code);
  },

  'GET /api/admin/overview': async req => {
    const days = Math.min(90, Math.max(1, +qs(req).get('days') || 14)), T = now(), t0 = dayStart(T);
    const dep = await q("SELECT COALESCE(SUM(amount),0) s, COUNT(*) c FROM deposits WHERE status='paid'");
    const wo = await q("SELECT COALESCE(SUM(amount),0) s, COUNT(*) c FROM withdrawals WHERE status='paid'");
    const wp = await q("SELECT COALESCE(SUM(amount),0) s, COUNT(*) c FROM withdrawals WHERE status='pending'");
    const kpi = {
      depositsIn: dep.s, depositsCount: dep.c, depositsToday: await cnt("SELECT COALESCE(SUM(amount),0) n FROM deposits WHERE status='paid' AND paid_at>=?", t0),
      withdrawalsOut: wo.s, withdrawalsCount: wo.c, withdrawalsToday: await cnt("SELECT COALESCE(SUM(amount),0) n FROM withdrawals WHERE status='paid' AND updated_at>=?", t0),
      pendingWdAmt: wp.s, pendingWdCount: wp.c, net: dep.s - wo.s,
      bonusGiven: await cnt("SELECT COALESCE(SUM(amount),0) n FROM ledger WHERE kind='bonus' AND user_id IN (SELECT id FROM users WHERE demo=0)"), prizesGiven: await cnt("SELECT COALESCE(SUM(amount),0) n FROM ledger WHERE kind='run' AND user_id IN (SELECT id FROM users WHERE demo=0)"),
      liability: await cnt('SELECT COALESCE(SUM(amount),0) n FROM ledger WHERE user_id IN (SELECT id FROM users WHERE demo=0)'),
      players: await cnt("SELECT COUNT(*) n FROM users WHERE role='player' AND demo=0"), playersToday: await cnt("SELECT COUNT(*) n FROM users WHERE role='player' AND demo=0 AND created_at>=?", t0),
      gamesToday: await cnt("SELECT COUNT(*) n FROM runs WHERE status='done' AND finished_at>=? AND user_id IN (SELECT id FROM users WHERE demo=0)", t0), gamesTotal: await cnt("SELECT COUNT(*) n FROM runs WHERE status='done' AND user_id IN (SELECT id FROM users WHERE demo=0)"),
      pendingReceipts: await cnt("SELECT COUNT(*) n FROM receipts WHERE status='pending'"), pendingDeposits: await cnt("SELECT COUNT(*) n FROM deposits WHERE status='pending' AND created_at>?", T - DAY),
      heldDeposits: await cnt("SELECT COUNT(*) n FROM deposits WHERE status='held'"),
      affiliateDue: (await affiliateRows()).reduce((t, r) => t + r.due, 0),
    };
    const series = [];
    for (let i = days - 1; i >= 0; i--) {
      const a = t0 - i * DAY, b = a + DAY;
      series.push({ ts: a, in: await cnt("SELECT COALESCE(SUM(amount),0) n FROM deposits WHERE status='paid' AND paid_at>=? AND paid_at<?", a, b),
        out: await cnt("SELECT COALESCE(SUM(amount),0) n FROM withdrawals WHERE status='paid' AND updated_at>=? AND updated_at<?", a, b),
        signups: await cnt("SELECT COUNT(*) n FROM users WHERE role='player' AND demo=0 AND created_at>=? AND created_at<?", a, b) });
    }
    const recent = [
      ...await qa("SELECT 'deposit' kind,u.name,d.amount amt,d.status,COALESCE(d.paid_at,d.created_at) ts,d.provider note FROM deposits d JOIN users u ON u.id=d.user_id ORDER BY ts DESC LIMIT 25"),
      ...await qa("SELECT 'withdrawal' kind,u.name,w.amount amt,w.status,w.updated_at ts,w.type note FROM withdrawals w JOIN users u ON u.id=w.user_id ORDER BY ts DESC LIMIT 25"),
      ...await qa("SELECT 'bonus' kind,u.name,l.amount amt,'paid' status,l.created_at ts,'' note FROM ledger l JOIN users u ON u.id=l.user_id WHERE l.kind='bonus' ORDER BY ts DESC LIMIT 25"),
    ].sort((x, y) => y.ts - x.ts).slice(0, 30);
    return { kpi, series, recent, top: await qa('SELECT name,best FROM users WHERE best>0 AND demo=0 ORDER BY best DESC LIMIT 5'), who: { name: req.admin.name, email: req.admin.email, role: req.admin.role } };
  },

  'GET /api/admin/withdrawals': async req => {
    const st = qs(req).get('status');
    return await qa(`SELECT w.id,w.amount amt,w.type,w.pix_key key,w.status,w.created_at ts,w.updated_at upd,u.id uid,u.name,u.phone,u.email,a.name proc,
      (SELECT COUNT(*) FROM runs r WHERE r.user_id=u.id AND r.status='done') games,
      (SELECT COALESCE(SUM(l.amount),0) FROM ledger l WHERE l.user_id=u.id AND l.kind IN ('deposit','deposit_unhold','deposit_hold')) deposited,
      (SELECT COALESCE(SUM(l.amount),0) FROM ledger l WHERE l.user_id=u.id AND l.kind IN ('run','bonus')) earned
      FROM withdrawals w JOIN users u ON u.id=w.user_id LEFT JOIN users a ON a.id=w.processed_by ${st ? 'WHERE w.status=?' : ''}
      ORDER BY (w.status='pending') DESC, w.created_at DESC LIMIT 200`, ...(st ? [st] : []));
  },
  'POST /api/admin/withdrawals/:id': async (req, b, p) => await tx(async () => {
    if (b.status !== 'paid' && b.status !== 'rejected') throw new HttpError(400, 'Status inválido.');
    const w = await q('SELECT * FROM withdrawals WHERE id=?', p.id);
    if (!w) throw new HttpError(404, 'Saque não encontrado.');
    if (w.status !== 'pending') throw new HttpError(409, 'Este saque já foi processado por outro administrador.');
    await run('UPDATE withdrawals SET status=?,updated_at=?,processed_by=? WHERE id=?', b.status, now(), req.admin.id, w.id);
    if (b.status === 'rejected') await credit(w.user_id, w.amount, 'wd_refund', w.id);
    await audit(req, b.status === 'paid' ? 'saque pago' : 'saque recusado', `${brl(w.amount)} · ${(await q('SELECT name FROM users WHERE id=?', w.user_id)).name}`);
    return { ok: true };
  }),

  'POST /api/admin/withdrawals/:id/pix': async (req, b, p) => {   // paga o saque automaticamente pela KirvusPay (só o dono)
    needOwner(req);
    const w = await tx(async () => {
      const x = await q('SELECT * FROM withdrawals WHERE id=?', p.id);
      if (!x) throw new HttpError(404, 'Saque não encontrado.');
      if (x.status !== 'pending') throw new HttpError(409, 'Este saque já foi processado por outro administrador.');
      await run("UPDATE withdrawals SET status='sending',updated_at=?,processed_by=? WHERE id=?", now(), req.admin.id, x.id);
      return x;
    });
    const h = sha('wd:' + w.id), idem = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;   // UUID v4 fixo por saque: reenviar não paga 2x
    let r;
    try {
      r = await kirvusCall('POST', '/balance', { amount: w.amount, pix_key: w.pix_key, pix_key_type: { cpf: 'cpf', tel: 'phone', email: 'email', rand: 'random' }[w.type], postback_url: (await publicUrl()).startsWith('https://') ? (await publicUrl()) + '/api/pix/payout-webhook/' + (await webhookSecret()) : undefined }, { 'Idempotency-Key': idem });
    } catch (e) {
      await run("UPDATE withdrawals SET status='pending',updated_at=? WHERE id=? AND status='sending'", now(), w.id);   // volta para a fila
      throw new HttpError(502, 'A KirvusPay não aceitou o saque' + (e.providerMsg ? ': ' + e.providerMsg : '.') + ' Nada foi debitado do jogador.');
    }
    const d = r.data || {}, done = d.status === 'approved';
    await run('UPDATE withdrawals SET status=?,payout_id=?,updated_at=? WHERE id=?', done ? 'paid' : 'sending', String(d.payout_id || ''), now(), w.id);
    await audit(req, 'saque enviado via KirvusPay', `${brl(w.amount)} · ${(await q('SELECT name FROM users WHERE id=?', w.user_id)).name}`);
    return { ok: true, status: done ? 'paid' : 'sending' };
  },
  'POST /api/admin/announce': async (req, b) => {   // comunicado do dono: texto livre, quantidade e intervalo; título fixo no servidor (sempre "Comunicado")
    needOwner(req);
    await limit('announce:' + req.admin.id, 10, 6e4);
    const text = String(b.text || '').trim().slice(0, 140);
    if (text.length < 3) throw new HttpError(400, 'Escreva a mensagem do comunicado.');
    const count = b.count === undefined ? 1 : Number(b.count), gap = b.intervalSec === undefined ? 0 : Number(b.intervalSec);
    if (!Number.isInteger(count) || count < 1 || count > 100) throw new HttpError(400, 'Quantidade: de 1 a 100.');
    if (count > 1 && (!Number.isFinite(gap) || gap < 2 || gap > 3600)) throw new HttpError(400, 'Intervalo: de 2 a 3600 segundos.');
    if (count > 1 && (count - 1) * gap > 50) throw new HttpError(400, 'Na Vercel, quantidade × intervalo deve dar no máximo ~50 segundos (ex.: 10 envios a cada 5 s).');
    const managerId = b.managerId ? Number(b.managerId) : null;
    const sendOnce = async () => {
      const subs = await qa("SELECT s.* FROM push_subs s JOIN users u ON u.id=s.admin_id WHERE u.role='manager'" + (managerId ? ' AND s.admin_id=?' : ''), ...(managerId ? [managerId] : []));
      const res = await Promise.all(subs.map(async x => await pushSend(x, { title: '📣 Comunicado', body: text, url: '/gerente' })));
      return res.filter(Boolean).length;
    };
    const sent = await sendOnce();
    await audit(req, 'enviou comunicado', `${text}${count > 1 ? ` (x${count}, a cada ${gap}s)` : ''}`);
    if (count > 1) bg((async () => {   // demais envios continuam depois da resposta (waitUntil)
      for (let i = 1; i < count; i++) { await new Promise(r => setTimeout(r, gap * 1000)); try { await sendOnce(); } catch (e) { console.error('announce:', e.message); } }
    })());
    return { ok: true, sent, scheduled: count - 1 };
  },
  'GET /api/admin/mgr/overview': async req => {   // painel do gerente: só a PRÓPRIA equipe, números reais, somente leitura, nomes abreviados
    if (req.admin.role !== 'manager') throw new HttpError(403, 'Painel exclusivo de gerentes.');
    const mid = req.admin.id, t0 = dayStart(now()), days = Math.min(30, Math.max(7, +qs(req).get('days') || 14));
    const base = "FROM deposits d JOIN users x ON x.id=d.user_id JOIN affiliates a ON a.code=x.ref_code WHERE a.manager_id=? AND x.demo=0 AND d.status='paid'";
    const sum = async (extra, ...p) => (await q('SELECT COALESCE(SUM(d.amount),0) n ' + base + extra, mid, ...p)).n;
    const dep = async (extra, ...p) => await cnt('SELECT COUNT(DISTINCT d.user_id) n ' + base + extra, mid, ...p);
    const series = [];
    for (let i = days - 1; i >= 0; i--) {
      const x = t0 - i * DAY, y = x + DAY;
      series.push({ ts: x,
        clicks: await cnt('SELECT COUNT(*) n FROM visits v JOIN affiliates a ON a.code=v.ref WHERE a.manager_id=? AND v.ts>=? AND v.ts<?', mid, x, y),
        signups: await cnt('SELECT COUNT(*) n FROM users u JOIN affiliates a ON a.code=u.ref_code WHERE a.manager_id=? AND u.demo=0 AND u.created_at>=? AND u.created_at<?', mid, x, y),
        depositors: await dep(' AND d.paid_at>=? AND d.paid_at<?', x, y), deposited: await sum(' AND d.paid_at>=? AND d.paid_at<?', x, y) });
    }
    const pubUrl = (await publicUrl()) || '';
    const team = (await affiliateRows(mid)).map(r => ({ name: r.name, code: r.code, link: pubUrl + '/?ref=' + r.code, clicks: r.clicks, visitors: r.visitors, signups: r.signups, depositors: r.depositors, deposited: r.deposited, active: !!r.active }));
    const players = (await qa(`SELECT u.name,u.created_at ts,a.name aff,
        COALESCE((SELECT SUM(d.amount) FROM deposits d WHERE d.user_id=u.id AND d.status='paid'),0) deposited,
        (SELECT MIN(d.paid_at) FROM deposits d WHERE d.user_id=u.id AND d.status='paid') firstDep
      FROM users u JOIN affiliates a ON a.code=u.ref_code WHERE a.manager_id=? AND u.demo=0 ORDER BY u.created_at DESC LIMIT 200`, mid))
      .map(x => ({ name: mask(x.name), ts: x.ts, aff: x.aff, deposited: x.deposited, firstDep: x.firstDep }));
    const deposits = (await qa(`SELECT d.amount,d.paid_at ts,x.name,a.name aff,
        (d.paid_at=(SELECT MIN(e.paid_at) FROM deposits e WHERE e.user_id=d.user_id AND e.status IN ('paid','held'))) first
      ` + base + ' ORDER BY d.paid_at DESC LIMIT 100', mid)).map(x => ({ name: mask(x.name), amount: x.amount, ts: x.ts, aff: x.aff, first: !!x.first }));
    return {
      name: req.admin.name, days, series, team, players, deposits,
      today: { depositors: await dep(' AND d.paid_at>=?', t0), deposited: await sum(' AND d.paid_at>=?', t0), signups: series[series.length - 1].signups, clicks: series[series.length - 1].clicks },
      total: { depositors: await dep(''), deposited: await sum(''), signups: team.reduce((n, r) => n + r.signups, 0), clicks: team.reduce((n, r) => n + r.clicks, 0) },
    };
  },
  'GET /api/admin/kirvus-balance': async req => { needOwner(req); const r = await kirvusCall('GET', '/balance'); return r.data || {}; },

  'GET /api/admin/push/key': async req => ({ key: (await vapidKeys()).pub }),
  'POST /api/admin/push/subscribe': async (req, b) => {
    const ep = String(b.endpoint || ''), k = b.keys || {}, p256 = String(k.p256dh || ''), au = String(k.auth || '');
    if (!pushEndpointOk(ep)) throw new HttpError(400, 'Endereço de notificação não reconhecido.');
    if (!/^[\w-]+$/.test(p256) || Buffer.from(p256, 'base64url').length !== 65 || !/^[\w-]+$/.test(au) || Buffer.from(au, 'base64url').length !== 16) throw new HttpError(400, 'Chaves de notificação inválidas.');
    await run('INSERT INTO push_subs VALUES(?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET admin_id=excluded.admin_id,p256dh=excluded.p256dh,auth=excluded.auth', ep, req.admin.id, p256, au, now());
    await run('DELETE FROM push_subs WHERE admin_id=? AND endpoint NOT IN (SELECT endpoint FROM push_subs WHERE admin_id=? ORDER BY created_at DESC LIMIT 10)', req.admin.id, req.admin.id);
    return { ok: true };
  },
  'POST /api/admin/push/unsubscribe': async (req, b) => { await run('DELETE FROM push_subs WHERE endpoint=? AND admin_id=?', String(b.endpoint || ''), req.admin.id); return { ok: true }; },
  'POST /api/admin/push/test': async req => {
    await limit('pushtest:' + req.admin.id, 5, 6e4);
    const subs = await qa('SELECT * FROM push_subs WHERE admin_id=?', req.admin.id);
    if (!subs.length) throw new HttpError(409, 'O servidor não tem este aparelho cadastrado. Toque em Desativar e depois em Ativar neste aparelho.');
    const payload = { title: 'Teste de notificação ✅', body: 'Tudo certo! Você vai receber +1 depositante aqui.', url: req.admin.role === 'manager' ? '/gerente' : '/admin' };
    const res = await Promise.all(subs.map(async x => await pushSendEx(x, payload)));
    const n = res.filter(x => x.ok).length;
    if (!n) {
      const f = res[0];
      const why = f.gone ? 'o aparelho foi descadastrado pelo sistema (toque em Ativar de novo)' : f.status ? `${f.host} respondeu ${f.status}${f.body ? ' — ' + f.body : ''}` : `falha de rede do servidor (${f.error || 'sem resposta'})`;
      throw new HttpError(409, 'Não consegui entregar: ' + why + '.');
    }
    return { ok: true, sent: n };
  },
  'GET /api/admin/deposits': async () => await qa(`SELECT d.id,d.amount amt,d.status,d.pg_status,d.provider,d.created_at ts,d.paid_at,u.name,u.phone,u.email
      FROM deposits d JOIN users u ON u.id=d.user_id ORDER BY d.created_at DESC LIMIT 200`),
  'POST /api/admin/deposits/:id/confirm': async (req, b, p) => await tx(async () => {   // para o caso de o postback não chegar (confira antes no painel do provedor!)
    needOwner(req);
    const d = await q('SELECT * FROM deposits WHERE id=?', p.id);
    if (!d || !['pending', 'mismatch', 'cancelled'].includes(d.status)) throw new HttpError(409, 'Este depósito não está pendente.');
    await credit(d.user_id, d.amount, 'deposit', d.id); await run("UPDATE deposits SET status='paid',paid_at=? WHERE id=?", now(), d.id);
    await audit(req, 'depósito confirmado manualmente', `${brl(d.amount)} · ${d.id}`);
    return { ok: true };
  }),
  'POST /api/admin/deposits/:id/reverse': async (req, b, p) => await tx(async () => {
    needOwner(req);
    const d = await q('SELECT * FROM deposits WHERE id=?', p.id);
    if (!d || d.status !== 'paid') throw new HttpError(409, 'Só dá para estornar depósito pago.');
    await credit(d.user_id, -d.amount, 'deposit_hold', d.id + ':' + now()); await run("UPDATE deposits SET status='held' WHERE id=?", d.id);
    await audit(req, 'depósito estornado', `${brl(d.amount)} · ${d.id}`);
    return { ok: true };
  }),

  'GET /api/admin/receipts': async () => await qa(`SELECT r.id,r.status,r.created_at ts,r.reviewed_at,r.note,u.name,u.email,u.phone,a.name reviewer,
      (SELECT COALESCE(SUM(amount),0) FROM deposits d WHERE d.user_id=u.id AND d.status IN ('paid','held')) deposited
      FROM receipts r JOIN users u ON u.id=r.user_id LEFT JOIN users a ON a.id=r.reviewed_by ORDER BY (r.status='pending') DESC, r.created_at DESC LIMIT 200`),
  'POST /api/admin/receipts/:id': async (req, b, p) => await tx(async () => {
    if (b.status !== 'approved' && b.status !== 'rejected') throw new HttpError(400, 'Status inválido.');
    const r = await q('SELECT * FROM receipts WHERE id=?', p.id);
    if (!r) throw new HttpError(404, 'Comprovante não encontrado.');
    if (r.status !== 'pending') throw new HttpError(409, 'Este comprovante já foi analisado.');
    let paid = 0;
    if (b.status === 'approved' && (await bonusCents()) > 0) {
      try { await credit(r.user_id, await bonusCents(), 'bonus', 'receipt:' + r.user_id); paid = await bonusCents(); } catch (e) { if (!/UNIQUE/.test(e.message)) throw e; }   // bônus uma vez por jogador
    }
    await run('UPDATE receipts SET status=?,reviewed_by=?,reviewed_at=?,note=? WHERE id=?', b.status, req.admin.id, now(), String(b.note || '').slice(0, 200), r.id);
    await audit(req, b.status === 'approved' ? 'comprovante aprovado' : 'comprovante recusado', `${(await q('SELECT name FROM users WHERE id=?', r.user_id)).name}${paid ? ' · bônus ' + brl(paid) : ''}`);
    return { ok: true, bonus: paid };
  }),

  'GET /api/admin/players': async req => {
    const like = '%' + String(qs(req).get('q') || '').replace(/[%_]/g, '') + '%';
    return await qa(`SELECT u.id,u.name,u.email,u.phone,u.banned,u.created_at ts,u.best,
      COALESCE((SELECT SUM(amount) FROM ledger l WHERE l.user_id=u.id),0) balance,
      COALESCE((SELECT SUM(amount) FROM deposits d WHERE d.user_id=u.id AND d.status='paid'),0) deposited,
      COALESCE((SELECT SUM(amount) FROM withdrawals w WHERE w.user_id=u.id AND w.status='paid'),0) withdrawn,
      (SELECT COUNT(*) FROM runs r WHERE r.user_id=u.id AND r.status='done') games
      FROM users u WHERE u.role='player' AND u.demo=0 AND (u.name LIKE ? OR u.email LIKE ? OR u.phone LIKE ?) ORDER BY u.created_at DESC LIMIT 200`, like, like, like);
  },
  'POST /api/admin/players/:id/ban': async (req, b, p) => {
    const u = await q("SELECT * FROM users WHERE id=? AND role='player'", p.id);
    if (!u) throw new HttpError(404, 'Jogador não encontrado.');
    await run('UPDATE users SET banned=? WHERE id=?', b.banned ? 1 : 0, u.id);
    if (b.banned) await run('DELETE FROM sessions WHERE user_id=?', u.id);
    await audit(req, b.banned ? 'jogador suspenso' : 'jogador reativado', u.name);
    return { ok: true };
  },

  'GET /api/admin/admins': async req => { needOwner(req); return await qa("SELECT id,name,email,role,created_at ts FROM users WHERE role IN ('admin','owner','manager') ORDER BY (role='owner') DESC, created_at"); },
  'POST /api/admin/admins': async (req, b) => {
    needOwner(req);
    const name = String(b.name || '').trim().slice(0, 40), email = String(b.email || '').trim().toLowerCase(), pw = String(b.password || '');
    const newRole = b.role === 'manager' ? 'manager' : 'admin';
    if (!okEmail(email)) throw new HttpError(400, 'E-mail inválido.');
    const ex = await q('SELECT * FROM users WHERE email=?', email);
    if (ex) {
      if (ex.role !== 'player') throw new HttpError(409, 'Este e-mail já é de um administrador.');
      await run("UPDATE users SET role=? WHERE id=?", newRole, ex.id); await audit(req, 'promoveu a ' + newRole, ex.email);
      return { ok: true, promoted: true };
    }
    if (name.length < 2) throw new HttpError(400, 'Digite o nome.');
    if (pw.length < 8 || pw.length > 100) throw new HttpError(400, 'A senha do administrador deve ter pelo menos 8 caracteres.');
    const [h, salt] = setPass(pw);
    await run("INSERT INTO users(name,phone,email,role,pass_hash,pass_salt,created_at) VALUES(?,?,?,?,?,?,?)", name, 'a' + crypto.randomBytes(8).toString('hex'), email, newRole, h, salt, now());
    await audit(req, 'criou ' + newRole, email);
    return { ok: true };
  },
  'POST /api/admin/admins/:id/password': async (req, b, p) => {
    needOwner(req);
    const u = await q("SELECT * FROM users WHERE id=? AND role IN ('admin','owner','manager')", p.id), pw = String(b.password || '');
    if (!u) throw new HttpError(404, 'Administrador não encontrado.');
    if (pw.length < 8 || pw.length > 100) throw new HttpError(400, 'A senha deve ter pelo menos 8 caracteres.');
    const [h, salt] = setPass(pw);
    await run('UPDATE users SET pass_hash=?,pass_salt=? WHERE id=?', h, salt, u.id); await run('DELETE FROM sessions WHERE user_id=?', u.id);
    await audit(req, 'trocou senha de admin', u.email);
    return { ok: true };
  },
  'DELETE /api/admin/admins/:id': async (req, b, p) => {
    needOwner(req);
    const u = await q("SELECT * FROM users WHERE id=? AND role IN ('admin','manager')", p.id);
    if (!u) throw new HttpError(404, 'Conta não encontrada (o dono não pode ser removido).');
    await run('UPDATE affiliates SET manager_id=NULL WHERE manager_id=?', u.id); await run('DELETE FROM push_subs WHERE admin_id=?', u.id);
    await run("UPDATE users SET role='player', banned=? WHERE id=?", /^a[0-9a-f]{16}$/.test(u.phone) ? 1 : 0, u.id);   // contas criadas só para admin ficam suspensas
    await run('DELETE FROM sessions WHERE user_id=?', u.id);
    await audit(req, 'removeu administrador', u.email);
    return { ok: true };
  },

  'GET /api/admin/settings': async req => {
    const url = await publicUrl();
    return { difficulty: await getSetting('difficulty', 'normal'), kirvus: { configured: !!(await kirvusKey()), source: process.env.KIRVUS_API_KEY ? 'variável de ambiente' : 'painel' },
      bunny: { configured: !!(await bunnyKey()), source: process.env.BUNNY_API_KEY ? 'variável de ambiente' : 'painel' },
      publicUrl: url, depositsReady: !!(await bunnyKey()) && url.startsWith('https://'), bonusCents: await bonusCents(), wdMinCents: await wdMin(), wdMaxCents: await wdMax(), depMinCents: DEP_MIN, depMaxCents: DEP_MAX, role: req.admin.role };
  },
  'PUT /api/admin/settings': async (req, b) => {
    needOwner(req);
    const ch = [];
    if (b.difficulty !== undefined) { if (!DIFFS[b.difficulty]) throw new HttpError(400, 'Dificuldade inválida.'); await setSetting('difficulty', b.difficulty); ch.push('dificuldade'); }
    if (b.bunnyKey) { const v = String(b.bunnyKey).trim(); if (v.length < 8 || v.length > 300 || /\s/.test(v)) throw new HttpError(400, 'API Key inválida.'); await setSetting('bunny_key', v); ch.push('chave BunnyPay'); }
    if (b.kirvusKey) { const v = String(b.kirvusKey).trim(); if (v.length < 8 || v.length > 300 || /\s/.test(v)) throw new HttpError(400, 'API Key inválida.'); await setSetting('kirvus_key', v); ch.push('chave KirvusPay'); }
    if (typeof b.publicUrl === 'string') {
      const u = b.publicUrl.trim().replace(/\/+$/, '');
      if (u && !/^https:\/\/[^\s/]+$/.test(u)) throw new HttpError(400, 'A URL pública deve começar com https:// e não ter caminho. Ex.: https://meusite.com.br');
      await setSetting('public_url', u); ch.push('URL pública');
    }
    const num = async (f, k, min, max, label) => { if (b[f] === undefined) return; if (!Number.isInteger(b[f]) || b[f] < min || b[f] > max) throw new HttpError(400, `${label}: valor inválido.`); await setSetting(k, String(b[f])); ch.push(`${label} → ${brl(b[f])}`); };
    await num('bonusCents', 'bonus_cents', 0, 100000, 'Bônus do comprovante'); await num('wdMinCents', 'wd_min_cents', 500, 1000000, 'Saque mínimo'); await num('wdMaxCents', 'wd_max_cents', 500, 5000000, 'Saque máximo');
    if ((await wdMax()) < (await wdMin())) throw new HttpError(400, 'O saque máximo não pode ser menor que o mínimo.');
    if (ch.length) await audit(req, 'alterou configurações', ch.join('; '));
    return { ok: true };
  },
  'GET /api/admin/audit': async () => await qa('SELECT a.id,a.action,a.detail,a.created_at ts,u.name FROM audit a JOIN users u ON u.id=a.admin_id ORDER BY a.id DESC LIMIT 200'),
};


/* ---------- Web Push (notificação no celular do admin) — VAPID + aes128gcm (RFC 8030/8291/8292), sem dependências ---------- */
const PUSH_HOSTS = ['fcm.googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];
const PUSH_EXTRA = (process.env.PUSH_EXTRA_HOSTS || '').split(',').map(x => x.trim()).filter(Boolean);   // só para testes locais
function pushEndpointOk(ep) {
  try { const u = new URL(ep); return ep.length <= 700 && ((u.protocol === 'https:' && PUSH_HOSTS.some(h => u.hostname === h || u.hostname.endsWith('.' + h))) || PUSH_EXTRA.includes(u.hostname)); } catch { return false; }
}
async function vapidKeys() {
  let pub = await getSetting('vapid_pub', ''), priv = await getSetting('vapid_priv', '');
  if (!pub || !priv) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }), j = publicKey.export({ format: 'jwk' });
    pub = Buffer.concat([Buffer.from([4]), Buffer.from(j.x, 'base64url'), Buffer.from(j.y, 'base64url')]).toString('base64url');
    priv = privateKey.export({ format: 'pem', type: 'pkcs8' }); await setSetting('vapid_pub', pub); await setSetting('vapid_priv', priv);
  }
  return { pub, priv };
}
async function vapidAuth(endpoint) {
  const { pub, priv } = await vapidKeys(), u = new URL(endpoint), sub = 'mailto:' + (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(process.env.ADMIN_EMAIL || '') ? process.env.ADMIN_EMAIL : 'admin@tilejumper.app');
  const j = o => Buffer.from(JSON.stringify(o)).toString('base64url'), data = j({ typ: 'JWT', alg: 'ES256' }) + '.' + j({ aud: u.origin, exp: Math.floor(Date.now() / 1000) + 43200, sub });
  const sig = crypto.sign('sha256', Buffer.from(data), { key: priv, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `vapid t=${data}.${sig}, k=${pub}`;
}
function pushEncrypt(sub, payload) {   // RFC 8291
  const ua = Buffer.from(sub.p256dh, 'base64url'), authSecret = Buffer.from(sub.auth, 'base64url'), ecdh = crypto.createECDH('prime256v1'), asPub = ecdh.generateKeys(), shared = ecdh.computeSecret(ua), salt = crypto.randomBytes(16);
  const hk = (ikm, sl, info, n) => Buffer.from(crypto.hkdfSync('sha256', ikm, sl, info, n));
  const ikm = hk(shared, authSecret, Buffer.concat([Buffer.from('WebPush: info\0'), ua, asPub]), 32);
  const cek = hk(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16), nonce = hk(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce), ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPub.length]), asPub, ct]);
}
async function pushSendEx(sub, payload) {   // devolve o motivo real da recusa (status + resposta do Apple/Google)
  const host = (() => { try { return new URL(sub.endpoint).hostname; } catch { return '?'; } })();
  try {
    const auth = await vapidAuth(sub.endpoint);
    const r = await fetch(sub.endpoint, { method: 'POST', body: pushEncrypt(sub, JSON.stringify(payload)), signal: AbortSignal.timeout(10000),
      headers: { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high', Authorization: auth } });
    if (r.status === 404 || r.status === 410) { await run('DELETE FROM push_subs WHERE endpoint=?', sub.endpoint); return { ok: false, status: r.status, host, gone: true }; }   // aparelho desinscrito
    if (!r.ok) { const body = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160); let claims = ''; try { claims = Buffer.from(auth.split('t=')[1].split('.')[1], 'base64url').toString(); } catch {}
      console.error('Web Push recusado', r.status, host, body, '| claims:', claims, '| hora do servidor:', new Date().toISOString(), '| versao-push: v3'); return { ok: false, status: r.status, host, body }; }
    return { ok: true, status: r.status, host };
  } catch (e) { console.error('Web Push falhou:', e.message); return { ok: false, host, error: e.message }; }
}
const pushSend = async (sub, payload) => (await pushSendEx(sub, payload)).ok;
async function pushToAdmins(payload, onlyAdminId) {
  const subs = await qa("SELECT s.* FROM push_subs s JOIN users u ON u.id=s.admin_id WHERE u.role IN (" + (onlyAdminId ? "'admin','owner','manager'" : "'admin','owner'") + ")" + (onlyAdminId ? ' AND s.admin_id=?' : ''), ...(onlyAdminId ? [onlyAdminId] : []));
  const res = await Promise.all(subs.map(async x => await pushSend(x, payload)));
  return res.filter(Boolean).length;
}
async function notifyPendingDepositor(uid, amount) {   // PIX realmente gerado e ainda não pago -> só o gerente da equipe
  try {
    const u = (await q('SELECT name FROM users WHERE id=?', uid)) || { name: 'Jogador' };
    const m = await q('SELECT a.manager_id mid FROM users x JOIN affiliates a ON a.code=x.ref_code WHERE x.id=? AND a.manager_id IS NOT NULL', uid);
    if (m) await pushToAdmins({ title: 'Depositante pendente ⏳', body: `${brl(amount)} · ${String(u.name).split(/\s+/)[0]} · PIX gerado, aguardando pagamento`, url: '/gerente' }, m.mid);
  } catch (e) { console.error('notifyPendingDepositor:', e.message); }
}
async function notifyNewDepositor(uid, amount) {   // chamado só no 1º depósito pago do jogador
  try {
    const u = (await q('SELECT name FROM users WHERE id=?', uid)) || { name: 'Jogador' };
    const hoje = await cnt("SELECT COUNT(*) n FROM (SELECT user_id, MIN(paid_at) m FROM deposits WHERE status IN ('paid','held') GROUP BY user_id) WHERE m>=?", dayStart(now()));
    await pushToAdmins({ title: '+1 depositante 💰', body: `${brl(amount)} · ${String(u.name).split(/\s+/)[0]} · hoje: ${hoje}`, url: '/admin' });
    // gerente responsável pela equipe do afiliado que trouxe este jogador (só depósito real)
    const m = await q('SELECT a.manager_id mid FROM users x JOIN affiliates a ON a.code=x.ref_code WHERE x.id=? AND a.manager_id IS NOT NULL', uid);
    if (m) {
      const eq = await cnt("SELECT COUNT(*) n FROM (SELECT d.user_id, MIN(d.paid_at) mn FROM deposits d JOIN users x ON x.id=d.user_id JOIN affiliates a ON a.code=x.ref_code WHERE a.manager_id=? AND d.status IN ('paid','held') GROUP BY d.user_id) WHERE mn>=?", m.mid, dayStart(now()));
      await pushToAdmins({ title: '+1 depositante na sua equipe 💰', body: `${brl(amount)} · ${String(u.name).split(/\s+/)[0]} · hoje na equipe: ${eq}`, url: '/gerente' }, m.mid);
    }
  } catch (e) { console.error('notifyNewDepositor:', e.message); }
}

/* ---------- painel do afiliado (login próprio; só vê os PRÓPRIOS números reais) ---------- */
const mask = (n, e) => { n = String(n || '').trim(); return (n.split(/\s+/)[0] || '—').slice(0, 12) + ' ' + (n.split(/\s+/).length > 1 ? n.split(/\s+/).pop()[0] + '.' : ''); };
async function authAff(req) {
  const m = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '');
  if (!m) throw new HttpError(401, 'Faça login.');
  const a = await q('SELECT a.* FROM aff_sessions s JOIN affiliates a ON a.id=s.affiliate_id WHERE s.token_hash=? AND s.created_at>?', sha(m[1]), now() - 30 * DAY);
  if (!a) throw new HttpError(401, 'Sessão expirada. Entre novamente.');
  return a;
}
const affRoutes = {
  'POST /api/aff/login': async (req, b) => {
    const email = String(b.email || '').trim().toLowerCase();
    await limit('affauth:' + req.ip, 10, 6e5); await limit('afflogin:' + email, 5, 6e5);
    const a = email && (await q('SELECT * FROM affiliates WHERE email=? AND pass_hash IS NOT NULL', email));
    const ok = a && crypto.timingSafeEqual(Buffer.from(hashPw(String(b.password || ''), a.pass_salt), 'hex'), Buffer.from(a.pass_hash, 'hex'));
    if (!ok) throw new HttpError(401, 'E-mail ou senha incorretos.');
    if (!a.active) throw new HttpError(403, 'Seu link está pausado. Fale com o suporte.');
    const token = crypto.randomBytes(32).toString('hex'); await run('INSERT INTO aff_sessions VALUES(?,?,?)', sha(token), a.id, now());
    return { token };
  },
  'POST /api/aff/logout': async req => { const m = /^Bearer (\w+)$/.exec(req.headers.authorization || ''); if (m) await run('DELETE FROM aff_sessions WHERE token_hash=?', sha(m[1])); return { ok: true }; },

  'POST /api/aff/demo': async (req, b) => {   // cria uma conta de DEMONSTRAÇÃO (dinheiro fictício, sem saque/depósito, fora de todas as métricas e comissões)
    const a = await authAff(req); await limit('affdemo:' + a.id, 10, 36e5);
    const list = await qa('SELECT id FROM users WHERE demo_aff=?', a.id);
    if (list.length >= 3) throw new HttpError(400, 'Limite de 3 contas de demonstração. Redefina a senha de uma existente.');
    const n = list.length + 1, email = `demo-${a.code}-${crypto.randomBytes(2).toString('hex')}@demo.tilejumper.app`, pw = crypto.randomBytes(5).toString('hex'), [h, salt] = setPass(pw);
    await run("INSERT INTO users(name,phone,email,pass_hash,pass_salt,created_at,demo,demo_aff) VALUES(?,?,?,?,?,?,1,?)", 'Demo ' + n, 'd' + crypto.randomBytes(8).toString('hex'), email, h, salt, now(), a.id);
    return { email, password: pw };
  },
  'POST /api/aff/demo/:id/reset': async (req, b, p) => {
    const a = await authAff(req), u = await q('SELECT id,email FROM users WHERE id=? AND demo_aff=?', p.id, a.id);
    if (!u) throw new HttpError(404, 'Conta não encontrada.');
    const pw = crypto.randomBytes(5).toString('hex'), [h, salt] = setPass(pw);
    await run('UPDATE users SET pass_hash=?,pass_salt=? WHERE id=?', h, salt, u.id); await run('DELETE FROM sessions WHERE user_id=?', u.id);
    return { email: u.email, password: pw };
  },
  'GET /api/aff/me': async req => {
    const a = await authAff(req), row = (await affiliateRows()).find(r => r.id === a.id), t0 = dayStart(now()), series = [];
    for (let i = 13; i >= 0; i--) {
      const x = t0 - i * DAY, y = x + DAY;
      series.push({ ts: x, clicks: await cnt('SELECT COUNT(*) n FROM visits WHERE ref=? AND ts>=? AND ts<?', a.code, x, y), signups: await cnt('SELECT COUNT(*) n FROM users WHERE ref_code=? AND created_at>=? AND created_at<?', a.code, x, y),
        deposited: await cnt("SELECT COALESCE(SUM(d.amount),0) n FROM deposits d JOIN users u ON u.id=d.user_id WHERE u.ref_code=? AND d.status='paid' AND d.paid_at>=? AND d.paid_at<?", a.code, x, y) });
    }
    const players = (await qa(`SELECT u.name,u.created_at ts, COALESCE((SELECT SUM(amount) FROM deposits d WHERE d.user_id=u.id AND d.status='paid'),0) deposited FROM users u WHERE u.ref_code=? ORDER BY u.created_at DESC LIMIT 100`, a.code)).map(x => ({ name: mask(x.name), ts: x.ts, deposited: x.deposited }));
    return { name: a.name, code: a.code, link: ((await publicUrl()) || '') + '/?ref=' + a.code, pct: a.commission_bps / 100, ...row, series, players,
      demos: await qa('SELECT id,email FROM users WHERE demo_aff=? ORDER BY id', a.id), gameUrl: (await publicUrl()) || '',
      payouts: await qa('SELECT amount,note,created_at ts FROM affiliate_payouts WHERE affiliate_id=? ORDER BY id DESC LIMIT 50', a.id) };
  },
};

function csvCell(s) { s = String(s ?? ''); if (/^[=+\-@]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; }

/* ---------- servidor HTTP ---------- */
const HTML = path.join(__dirname, 'views', 'index.html');
const HEAD = {
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'",
};
function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...HEAD, ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req, maxBytes = 16384) {
  let pre; try { pre = req.body; } catch { throw new HttpError(400, 'JSON inválido.'); }   // na Vercel o corpo já pode vir lido em req.body
  if (pre !== undefined && pre !== null && pre !== '') {
    if (Buffer.isBuffer(pre)) pre = pre.toString('utf8');
    if (typeof pre === 'string') { if (pre.length > maxBytes) throw new HttpError(413, 'Corpo grande demais.'); try { return Promise.resolve(JSON.parse(pre)); } catch { throw new HttpError(400, 'JSON inválido.'); } }
    return Promise.resolve(pre);
  }
  if (req.readableEnded) return Promise.resolve({});
  return new Promise((ok, no) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > maxBytes) { no(new HttpError(413, 'Corpo grande demais.')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { ok(chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}); } catch { no(new HttpError(400, 'JSON inválido.')); } });
    req.on('error', no);
  });
}
function match(table, method, pathname) {
  for (const k of Object.keys(table)) {
    const [m, pat] = k.split(' '); if (m !== method) continue;
    const a = pat.split('/'), b = pathname.split('/'); if (a.length !== b.length) continue;
    const params = {}; if (a.every((s, i) => s[0] === ':' ? (params[s.slice(1)] = b[i]) : s === b[i])) return { fn: table[k], params };
  }
}

const ADMIN_HTML = path.join(__dirname, 'views', 'admin.html'), AFF_HTML = path.join(__dirname, 'views', 'afiliado.html'), MGR_HTML = path.join(__dirname, 'views', 'gerente.html');
async function handler(req, res) {
  req.ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || '?';
  const { pathname } = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) return send(res, 200, fs.readFileSync(HTML), 'text/html; charset=utf-8');
    if (req.method === 'GET' && (pathname === '/admin' || pathname === '/admin/')) return send(res, 200, fs.readFileSync(ADMIN_HTML), 'text/html; charset=utf-8');
    const PWA = { '/admin-sw.js': ['admin-sw.js', 'text/javascript; charset=utf-8'], '/admin.webmanifest': ['admin.webmanifest', 'application/manifest+json'], '/gerente.webmanifest': ['gerente.webmanifest', 'application/manifest+json'], '/admin-icon-192.png': ['admin-icon-192.png', 'image/png'], '/admin-icon-512.png': ['admin-icon-512.png', 'image/png'] };
    if (req.method === 'GET' && PWA[pathname]) return send(res, 200, fs.readFileSync(path.join(__dirname, 'views', PWA[pathname][0])), PWA[pathname][1], pathname === '/admin-sw.js' ? { 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' } : { 'Cache-Control': 'public, max-age=86400' });
    if (req.method === 'GET' && (pathname === '/afiliado' || pathname === '/afiliado/')) return send(res, 200, fs.readFileSync(AFF_HTML), 'text/html; charset=utf-8');
    if (req.method === 'GET' && (pathname === '/gerente' || pathname === '/gerente/')) return send(res, 200, fs.readFileSync(MGR_HTML), 'text/html; charset=utf-8');
    if (pathname === '/healthz') return send(res, 200, { ok: true });
    if (pathname.startsWith('/api/')) await ready();   // esquema do banco + conta do dono (só na 1ª vez de cada instância)
    if (pathname === '/api/admin/export.csv' && req.method === 'GET') {
      await requireAdmin(req);
      const rows = await qa("SELECT name,phone,email,created_at FROM users WHERE role='player' AND demo=0 ORDER BY created_at DESC");
      const csv = '\ufeffnome,email,telefone,data\n' + rows.map(r => [csvCell(r.name), csvCell(r.email), csvCell(r.phone), csvCell(new Date(r.created_at).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }))].join(',')).join('\n');
      return send(res, 200, csv, 'text/csv; charset=utf-8', { 'Content-Disposition': 'attachment; filename="cadastros.csv"' });
    }
    const img = /^\/api\/admin\/receipts\/([\w-]+)\/image$/.exec(pathname);
    if (img && req.method === 'GET') {
      await requireAdmin(req);
      const r = await q('SELECT mime,data FROM receipt_blobs WHERE id=?', img[1]);
      if (!r) throw new HttpError(404, 'Comprovante não encontrado.');
      return send(res, 200, Buffer.from(r.data), r.mime);
    }
    if (!pathname.startsWith('/api/')) return send(res, 404, { error: 'Não encontrado.' });
    const admin = pathname.startsWith('/api/admin/'), aff = pathname.startsWith('/api/aff/');
    const hit = match(admin ? adminRoutes : aff ? affRoutes : routes, req.method, pathname);
    if (!hit) return send(res, 404, { error: 'Rota inexistente.' });
    if (admin) req.admin = (pathname.startsWith('/api/admin/push/') || pathname.startsWith('/api/admin/mgr/')) ? (await requireStaff(req)) : (await requireAdmin(req));
    const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req, pathname === '/api/receipts' ? 3.2e6 : 16384);
    return send(res, 200, await hit.fn(req, body, hit.params));
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.message });
    console.error(e); return send(res, 500, { error: 'Erro interno.' });
  }
}

module.exports = { handler };
