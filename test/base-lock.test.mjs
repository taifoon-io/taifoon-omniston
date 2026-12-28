import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { lockOnBase } from '../src/index.mjs';

// two real orders from Base: one the other side returned after 241 s, one it paid on after 5 s (scripts/record-base-lock.mjs)
const { cases, said } = JSON.parse(readFileSync(new URL('./base-lock.json', import.meta.url), 'utf8')); const [BACK, PAID] = cases;
/** three providers that repeat the record; `lies[name](method, params, answer)` changes what one says, and null is a provider that fails */
const ask = (c, w = {}, lies = {}) => lockOnBase({ ...c.want, ...w }, { rpcs: ['a', 'b', 'c'], quorum: 2, send: async (rpc, { body }) => {
  const { method, params } = JSON.parse(body); const truth = structuredClone(said[`${method} ${JSON.stringify(params)}`]); const lie = lies[rpc] ?? lies.all; const result = lie ? lie(method, params, truth) : truth;
  return { json: async () => (result === null || result === undefined ? { error: {} } : { result }) };
} });

test('returned when the whole amount is back with its owner, ended when it was paid on', async () => {
  assert.deepEqual(cases.map((c) => c.state), ['returned', 'ended']); const r = await ask(BACK); assert.equal(r.state, 'returned'); assert.equal(r.providers, 3); assert.equal((await ask(PAID)).state, 'ended');
});
test('locked while its position has no end yet', async () => {
  const { position } = await ask(BACK); assert.equal((await ask(BACK, {}, { all: (m, p, x) => (m === 'eth_getLogs' && p[0].address === position ? [] : x) })).state, 'locked');
});
test('a return of less, or to somebody else, is no return', async () => {
  const { ended_by } = await ask(BACK); const change = (f) => ({ all: (m, p, x) => { if (m === 'eth_getTransactionReceipt' && p[0] === ended_by) for (const l of x.logs) if (l.topics.length === 3) f(l); return x; } });
  assert.equal((await ask(BACK, {}, change((l) => { l.data = `0x${'1'.padStart(64, '0')}`; }))).state, 'ended'); assert.equal((await ask(BACK, {}, change((l) => { l.topics[2] = `0x${'7'.repeat(64)}`; }))).state, 'ended');
});
test('another owner, amount or hash is not this order, and one provider alone proves nothing', async () => {
  for (const w of [{ owner: `0x${'7'.repeat(40)}` }, { units: '1' }, { hash: 'ab'.repeat(32) }]) assert.equal((await ask(BACK, w)).state, 'absent');
  assert.deepEqual(await ask(BACK, {}, { b: () => null, c: () => null }), { state: 'unknown' });
});
test('one provider that can search the logs is enough to find it, but two have to read its receipts', async () => {
  const blind = (m, p, x) => (m === 'eth_getLogs' ? null : x); const mute = () => null; assert.equal((await ask(BACK, {}, { b: blind, c: blind })).state, 'returned');
  assert.deepEqual(await ask(BACK, {}, { b: blind, c: blind, a: (m, p, x) => (m === 'eth_getTransactionReceipt' ? null : x) }), { state: 'unknown' }); assert.deepEqual(await ask(BACK, { hash: 'ab'.repeat(32) }, { b: blind, c: mute }), { state: 'unknown' }, 'finding nothing takes two');
});
test('with its transaction it is read at any later time, and a transaction that is not its lock proves nothing', async () => {
  const late = (m, p, x) => { if (m === 'eth_blockNumber') return '0xfffffff'; if (m === 'eth_getLogs') return Object.entries(said).filter(([k]) => k.startsWith('eth_getLogs') && k.includes(p[0].address)).flatMap(([, v]) => v).filter((l) => Number(l.blockNumber) >= Number(p[0].fromBlock) && Number(l.blockNumber) <= Number(p[0].toBlock)); return x; };
  const [back, paid] = await Promise.all([ask(BACK), ask(PAID)]);
  assert.equal((await ask(BACK, { block: undefined, transaction: back.transaction }, { all: late })).state, 'returned'); assert.equal((await ask(PAID, { block: undefined, transaction: paid.transaction }, { all: late })).state, 'ended');
  assert.deepEqual(await ask(BACK, { block: undefined, transaction: paid.transaction }, { all: late }), { state: 'unknown' });
});
