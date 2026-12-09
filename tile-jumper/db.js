'use strict';
/* Camada de banco: Turso (libSQL = SQLite na nuvem). Mesmo SQL de antes, só que assíncrono.
   Em produção (Vercel): TURSO_DATABASE_URL + TURSO_AUTH_TOKEN. Local: usa o arquivo ./data/local.db. */
const fs = require('node:fs');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const { createClient } = require('@libsql/client');

let url = process.env.TURSO_DATABASE_URL || process.env.DATABASE_URL || 'file:./data/local.db';
if (url.startsWith('libsql://')) url = 'https://' + url.slice('libsql://'.length);   // HTTP funciona melhor em funções serverless
if (url.startsWith('file:')) { try { fs.mkdirSync(path.dirname(url.slice(5)), { recursive: true }); } catch { /* ok */ } }
const client = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN || undefined });

const als = new AsyncLocalStorage();   // dentro de tx(), todas as consultas usam a mesma transação
const fix = a => a.map(v => v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v);
const exec = (sql, a) => (als.getStore() || client).execute({ sql, args: fix(a) });
const rowsOf = r => r.rows.map(row => { const o = {}; r.columns.forEach((c, i) => { o[c] = row[i]; }); return o; });

const q = async (sql, ...a) => rowsOf(await exec(sql, a))[0];
const qa = async (sql, ...a) => rowsOf(await exec(sql, a));
const run = async (sql, ...a) => {
  const r = await exec(sql, a);
  return { changes: r.rowsAffected, lastInsertRowid: r.lastInsertRowid == null ? null : Number(r.lastInsertRowid) };
};
async function tx(fn) {
  if (als.getStore()) return fn();   // já dentro de uma transação
  const t = await client.transaction('write');
  try { const r = await als.run(t, fn); await t.commit(); return r; }
  catch (e) { try { await t.rollback(); } catch { /* ok */ } throw e; }
  finally { t.close(); }
}

/* Cria/atualiza as tabelas só quando a versão do esquema muda (não a cada cold start). */
async function dbReady(migs, version) {
  let cur = null;
  try { const r = await client.execute("SELECT value FROM settings WHERE key='schema_v'"); cur = r.rows[0] ? r.rows[0][0] : null; } catch { /* tabela ainda não existe */ }
  if (cur === version) return;
  for (const m of migs) {
    if (/^\s*ALTER/i.test(m)) { try { await client.execute(m); } catch (e) { if (!/duplicate column/i.test(String(e.message))) throw e; } }
    else await client.executeMultiple(m.replace(/PRAGMA[^;]*;/gi, ''));
  }
  await client.execute({ sql: 'INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', args: ['schema_v', version] });
}

module.exports = { q, qa, run, tx, dbReady };
