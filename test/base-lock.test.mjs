import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BASE_ACCESS, lockOnBase, returnCall } from '../src/index.mjs';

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
test('a locked order comes with the call that returns it: to its own position, with its own terms, from 300 s after its opening', async () => {
  const { position, transaction } = await ask(BACK); const open = (more) => ({ all: (m, p, x) => { if (m === 'eth_getLogs' && p[0].address === position) return []; return more ? more(m, p, x) : x; } }); const { cancel } = await ask(BACK, {}, open()); const lock = Object.values(said).flat().find((l) => l?.transactionHash === transaction && l.data?.includes(BACK.want.hash));
  assert.equal(cancel.to, position); assert.equal(cancel.from_time, Number(lock.blockTimestamp) + 300); assert.match(BASE_ACCESS, /^0x[0-9a-f]{40}$/); assert.equal((await ask(BACK)).cancel, undefined, 'a returned one needs none');
  const w = cancel.data.slice(10).match(/.{64}/g); assert.equal((cancel.data.length - 10) % 64, 0); assert.deepEqual([w[0], w[2], `0x${w[3].slice(24)}`, BigInt(`0x${w[6]}`)], ['20'.padStart(64, '0'), BACK.want.hash, BACK.want.owner, BigInt(BACK.want.units)]);
  for (const data of ['0x', lock.data.slice(0, 200), lock.data.slice(0, 2 + 64 * 10), `0x${'f'.repeat(64)}${lock.data.slice(66)}`]) assert.equal(returnCall({ data }, position), null);
  const lie = (n) => open((m, p, x) => { if (m === 'eth_getTransactionReceipt') { const l = x.logs.find((y) => y.data.includes(BACK.want.hash)); l.data = `${l.data.slice(0, 2 + 64 * 2)}${String(n).padStart(64, '0')}${l.data.slice(2 + 64 * 3)}`; } return x; }).all;
  assert.deepEqual(await ask(BACK, {}, { a: lie(1), b: lie(2), c: lie(3) }), { state: 'unknown' }, 'providers that give different calls give none'); assert.deepEqual((await ask(BACK, {}, { a: lie(1), b: open().all, c: open().all })).cancel, cancel);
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
test('from the time the order was made it is found however late, and nothing found names the time it was read to', async () => {
  const LOCK = Number(Object.values(said).flat().find((l) => l?.transactionHash && l.topics?.[1] === undefined && l.data?.includes(BACK.want.hash))?.blockNumber); const T = 1_700_000_000; const timeOf = (n) => T + Math.floor((n - LOCK) / 5); const logs = Object.entries(said).filter(([k]) => k.startsWith('eth_getLogs')).flatMap(([, v]) => v);
  const chain = (tip, pace = timeOf) => (m, p, x) => { if (m === 'eth_getBlockByNumber') { const n = p[0] === 'latest' ? tip : Number(p[0]); return { number: `0x${n.toString(16)}`, timestamp: `0x${pace(n).toString(16)}` }; }
    if (m === 'eth_getLogs') return logs.filter((l, i) => l.address === p[0].address && logs.findIndex((o) => o.transactionHash === l.transactionHash && o.logIndex === l.logIndex) === i && Number(l.blockNumber) >= Number(p[0].fromBlock) && Number(l.blockNumber) <= Number(p[0].toBlock)); return x; };
  const at = (tip, w = {}, lies = {}) => ask(BACK, { block: undefined, since: T - 60, ...w }, { a: chain(tip), b: chain(tip), c: chain(tip), ...lies }); assert.ok(LOCK > 0);
  for (const later of [2_000, 5_000, 90_000, 4_000_000]) assert.equal((await at(LOCK + later)).state, 'returned', `${later} blocks later`);
  const { ended_by, position } = await ask(BACK); const slow = (tip, by) => (m, p, x) => { const y = chain(tip)(m, p, x); if (m !== 'eth_getLogs' || p[0].address !== position) return y; const end = { ...logs.find((l) => l.transactionHash === ended_by && l.address === position), blockNumber: `0x${(LOCK + by).toString(16)}` }; return LOCK + by >= Number(p[0].fromBlock) && LOCK + by <= Number(p[0].toBlock) ? [end] : []; };
  for (const [tip, by, state] of [[3_000, 1_825, 'returned'], [60_000, 50_000, 'returned'], [60_000, 70_000, 'locked'], [200_000, 150_000, 'unknown']]) { const all = slow(LOCK + tip, by); assert.equal((await at(LOCK + tip, {}, { a: all, b: all, c: all })).state, state, `ended ${by} blocks after its lock, read at ${tip}`); }
  for (const [holds, state] of [[BigInt(BACK.want.units), 'locked'], [BigInt(BACK.want.units) - 1n, 'unknown'], [null, 'unknown']]) { const quiet = slow(LOCK + 3_400_000, 9_000_000); let pages = 0; const all = (m, p, x) => { if (m === 'eth_call') return holds === null ? null : `0x${holds.toString(16).padStart(64, '0')}`; if (m === 'eth_getLogs' && p[0].address === position) pages += 1; return quiet(m, p, x); };
    const r = await at(LOCK + 3_400_000, {}, { a: all, b: all, c: all }); assert.equal(r.state, state, 'eight days on'); if (state === 'locked') { assert.equal(r.cancel.to, position); assert.equal(pages, 15, 'one round of pages a provider, then its balance'); } }
  const none = { hash: 'ab'.repeat(32) }; assert.deepEqual(await at(LOCK + 100, none), { state: 'absent', read_to: T + 20 }); const late = await at(LOCK + 90_000, none); assert.equal(late.state, 'absent'); assert.ok(Math.abs(late.read_to - (T + 820)) <= 10);
  assert.equal((await at(LOCK + 2_000, none, { b: chain(LOCK + 50), c: chain(LOCK + 100) })).read_to, T + 20, 'two providers have read that far, one alone does not count');
  assert.equal((await at(LOCK + 2_000, none, { b: () => null, c: () => null })).state, 'unknown'); assert.equal((await at(LOCK + 90_000, none, { a: chain(LOCK + 90_000, (n) => T + Math.floor((n - LOCK) / 50)), b: chain(LOCK + 90_000, (n) => T + Math.floor((n - LOCK) / 50)), c: () => null })).state, 'unknown', 'blocks that do not reach back to the order prove nothing');
});
