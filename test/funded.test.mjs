import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { funded, SIDES } from '../src/index.mjs';

// a real position on Base that paid its recipient, as one provider reads it (scripts/record-base.mjs)
const { want, said } = JSON.parse(readFileSync(new URL('./base.json', import.meta.url), 'utf8'));
const RPCS = ['a', 'b', 'c']; const word = (n) => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
/** providers that repeat the record; `lies[name](method, params, answer)` changes what one of them says, and null is a provider that fails */
const ask = (w = {}, lies = {}) => funded({ ...want, ...w }, { rpcs: RPCS, quorum: 2, send: async (rpc, { body }) => {
  const { method, params } = JSON.parse(body); const truth = structuredClone(said[`${method} ${JSON.stringify(params)}`]); const lie = lies[rpc] ?? lies.all; const result = lie ? lie(method, params, truth) : truth;
  return { json: async () => (result === null || result === undefined ? { error: { code: 1 } } : { result }) };
} });
const PAID = await ask(); const BEFORE = { now: PAID.ends_at - 60 };
/** the same position a minute before its end, not yet paid out */
const open = (held = PAID.funds) => (method, params, x) => (method === 'eth_getLogs' && params[0].address === PAID.position ? [] : method === 'eth_call' && params[0].to === SIDES.base.token.address ? word(held) : x);

test('a position that paid reads paid, by every provider', () => {
  assert.equal(PAID.state, 'paid'); assert.equal(PAID.providers, 3); assert.equal(PAID.recipient, want.recipient); assert.ok(PAID.arrives > 0n && PAID.arrives < PAID.funds);
});
test('funded only while the whole amount lies there and time is left', async () => {
  const state = async (...a) => (await ask(...a)).state;
  assert.equal(await state(BEFORE, { all: open() }), 'funded'); assert.equal(await state(BEFORE, { all: open(PAID.funds - 1n) }), 'empty');
  assert.equal(await state({ now: PAID.ends_at }, { all: open() }), 'ended');
});
test('a position with another recipient, less money, another token or terms the contract does not derive is not yours', async () => {
  assert.deepEqual(await ask({ recipient: `0x${'7'.repeat(40)}` }), { state: 'absent' }); assert.deepEqual(await ask({ arrives: PAID.arrives + 1n }), { state: 'absent' });
  assert.deepEqual(await ask({ hash: 'ab'.repeat(32) }), { state: 'absent' });
  const token = (m, p, x) => (m === 'eth_getTransactionByHash' ? { ...x, input: x.input.replaceAll(SIDES.base.token.address.slice(2), '7'.repeat(40)) } : x); assert.deepEqual(await ask({}, { all: token }), { state: 'absent' });
  const derived = (m, p, x) => (m === 'eth_call' && p[0].to !== SIDES.base.token.address ? word(7) : x); assert.deepEqual(await ask({}, { all: derived }), { state: 'absent' });
  const from = (m, p, x) => (m === 'eth_getTransactionReceipt' ? { ...x, logs: x.logs.map((l) => ({ ...l, address: `0x${'7'.repeat(40)}` })) } : x); assert.deepEqual(await ask({}, { all: from }), { state: 'absent' });
});
test('one provider alone never makes it funded, and two carry it when the third fails', async () => {
  const empty = open(0n); assert.equal((await ask(BEFORE, { a: open(), b: empty, c: empty })).state, 'empty');
  assert.equal((await ask(BEFORE, { a: open(), b: () => null, c: () => null })).state, 'unknown'); assert.equal((await ask({}, { all: () => null })).state, 'unknown');
  const two = await ask(BEFORE, { a: open(), b: open(), c: () => null }); assert.deepEqual([two.state, two.providers], ['funded', 2]);
  const search = (m, p, x) => (m === 'eth_getLogs' ? null : open()(m, p, x)); const found = await ask(BEFORE, { a: open(), b: search, c: search }); assert.deepEqual([found.state, found.providers], ['funded', 3]);
});
test('posted only when two providers see its block posted to Ethereum', async () => {
  const early = (m, p, x) => (m === 'eth_getBlockByNumber' && p[0] === 'safe' ? { ...x, number: '0x1' } : open()(m, p, x)); const at = async (lies) => { const f = await ask(BEFORE, lies); return [f.state, f.posted]; };
  assert.deepEqual(await at({ all: open() }), ['funded', true]); assert.deepEqual(await at({ all: early }), ['funded', false]);
  assert.deepEqual(await at({ a: open(), b: early, c: early }), ['funded', false]);
});
test('the search covers a quarter of an hour without a gap, in pages a public provider answers', async () => {
  const asked = []; await ask({ hash: 'ab'.repeat(32) }, { all: (m, p, x) => { if (m === 'eth_getLogs') asked.push([Number(p[0].fromBlock), Number(p[0].toBlock)]); return x; } });
  const pages = [...new Set(asked.map(String))].map((x) => x.split(',').map(Number)).sort((a, b) => a[0] - b[0]); // each provider asks the same pages
  assert.ok(pages.every(([a, b], i) => b - a < 1_000 && (i === 0 || a === pages[i - 1][1] + 1))); assert.ok(pages.at(-1)[1] - pages[0][0] + 1 >= 4_500);
});
