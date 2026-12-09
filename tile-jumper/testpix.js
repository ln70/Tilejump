'use strict';
/* Testa a API Key da KirvusPay consultando o saldo (não cria cobrança nem mexe em dinheiro).
   Windows CMD:  set KIRVUS_API_KEY=sua-chave   &&   npm run testpix        */
const BASE = (process.env.KIRVUS_BASE || 'https://app.kirvuspayv2.com.br/gateway/v1').replace(/\/+$/, '');
const key = (process.argv[2] || process.env.KIRVUS_API_KEY || '').trim();
(async () => {
  if (!key) { console.log('❌ Informe a chave:  set KIRVUS_API_KEY=sua-chave'); process.exit(1); }
  try {
    const r = await fetch(BASE + '/balance', { headers: { 'X-API-Key': key }, signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.success) console.log('✅ Chave válida. Loja: ' + j.data.store_name + ' · KYC: ' + j.data.kyc_status + ' · saldo disponível: ' + j.data.balance.available_formatted);
    else if (r.status === 401) console.log('❌ Chave ausente/inválida ou loja inativa (401).');
    else if (r.status === 403) console.log('❌ Chave sem permissão para esta rota (403).');
    else console.log('❌ Falha', r.status, JSON.stringify(j).slice(0, 300));
  } catch (e) { console.log('❌ Não consegui falar com a KirvusPay:', e.message); }
})();
