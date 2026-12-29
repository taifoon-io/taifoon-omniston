import test from 'node:test';
import assert from 'node:assert/strict';
import { BASE_ORDERS, SIDES, tonWallet, wallet } from '../src/index.mjs';

const OWNER = `0x${'2'.repeat(40)}`; const word = (n) => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
/** three providers; each says [what the wallet holds, what it approved, how many transactions it sent], or null when it fails */
const ask = (...said) => wallet({ owner: OWNER, units: 25n }, { rpcs: ['0', '1', '2'], quorum: 2, send: async (rpc, { body }) => { const s = said[rpc]; const { method, params: [{ data }] } = JSON.parse(body); return { json: async () => (s ? { result: method === 'eth_getTransactionCount' ? `0x${(s[2] ?? 7).toString(16)}` : word(data.startsWith('0x70a08231') ? s[0] : s[1]) } : { error: {} }) }; } });

test('ready only with the money and the approval, as two providers read them', async () => {
  assert.equal((await ask([25, 25], [25, 25], null)).state, 'ready'); assert.equal((await ask([24, 25], [24, 25], [24, 25])).state, 'no_money');
  assert.deepEqual(await ask([25, 25], null, null), { state: 'unknown' }); assert.deepEqual(await ask([25, 25], [25, 0], null), { state: 'unknown' });
});
test('a missing approval comes with the call that gives it: the order contract, this amount, no more', async () => {
  const w = await ask([25, 24], [25, 24], [25, 24]); assert.equal(w.state, 'no_approval'); assert.equal(w.approve.to, SIDES.base.token.address);
  assert.equal(w.approve.data, `0x095ea7b3${BASE_ORDERS.slice(2).padStart(64, '0')}${word(25).slice(2)}`);
});
test('how many transactions of the wallet are mined is what two providers have seen at least', async () => {
  for (const [said, sent] of [[[7, 7, 7], 7], [[7, 8, 7], 7], [[8, 7, 8], 8], [[9, 8, 7], 8]]) assert.equal((await ask(...said.map((n) => [25, 25, n]))).sent, sent, String(said)); assert.equal((await ask([25, 25, 0], [25, 25, 0], null)).sent, 0);
});

const TON = `0:${'3'.repeat(64)}`; const own = (host, usdt, gram) => (url) => { const u = new URL(url); if (u.host !== host) return null; const jetton = /jetton/.test(u.pathname);
  return host === 'toncenter.com' ? { status: 200, body: jetton ? { jetton_wallets: usdt === null ? [] : [{ balance: String(usdt) }] } : { accounts: [{ balance: String(gram) }] } }
    : jetton && usdt === null ? { status: 404, body: { error: `account ${TON} has no jetton wallet` } } : { status: 200, body: { balance: jetton ? String(usdt) : gram } }; };
/** the two indexes of TON; each says [USDT, Gram], or null when it fails */
const onTon = (a, b, w = {}) => tonWallet({ owner: TON, units: 25n, attach: 400_000_000n, ...w }, { wait: 0, send: async (url) => { const r = (a && own('toncenter.com', ...a)(url)) || (b && own('tonapi.io', ...b)(url)) || { status: 500, body: {} }; return { ok: r.status === 200, status: r.status, json: async () => r.body }; } });
test('on TON a wallet is ready with its USDT, the Gram the message attaches and the fee, as both indexes read them', async () => {
  const state = async (...a) => (await onTon(...a)).state; assert.equal(await state([25, 420_000_000], [25, 420_000_000]), 'ready');
  assert.equal(await state([25, 419_999_999], [25, 419_999_999]), 'no_gram'); assert.equal(await state([24, 10 ** 10], [24, 10 ** 10]), 'no_money'); assert.equal(await state([null, 10 ** 10], [null, 10 ** 10]), 'no_money', 'it never had any USDT');
  assert.equal(await state([25, 10 ** 10], null), 'unknown'); assert.equal(await state([25, 10 ** 10], [26, 10 ** 10]), 'unknown'); assert.equal(await state([25, 10 ** 10], [25, 1]), 'unknown');
});
