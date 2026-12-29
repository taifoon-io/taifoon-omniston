import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Cell, beginCell } from '@ton/core';
import { baseTime, funded, payoutCall, SIDES, termsOf, tonPosition } from '../src/index.mjs';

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
test('of two positions under one hash the one that pays counts, and one that cannot be read leaves an ended one unproven', async () => {
  const DEAD = '9'.repeat(40); const TX = `0x${'d'.repeat(64)}`; const LOCKED = PAID.position.slice(2); const isHead = (p) => p[0]?.address === '0xaca3e2f9b61a44892926bc6c3e104192e7d1c3cd';
  // the same opening once more in its own transaction, at another address, which holds nothing
  const swap = (x) => JSON.parse(JSON.stringify(x).replaceAll(LOCKED, DEAD).replaceAll(PAID.transaction, TX));
  const twice = (first, broken = false) => (m, p, x) => {
    if (m === 'eth_getLogs' && isHead(p)) { const own = x.filter((l) => l.data.includes(LOCKED)); return first ? [...swap(own), ...x] : [...x, ...swap(own)]; }
    if (p[0]?.address === `0x${DEAD}`) return []; if (p[0] === TX) return broken ? null : swap(said[`${m} ${JSON.stringify([PAID.transaction])}`]); if (m === 'eth_call' && String(p[0].data).includes(DEAD)) return word(0); return x;
  };
  for (const first of [true, false]) { const r = await ask({}, { all: twice(first) }); assert.deepEqual([r.state, r.position], ['paid', PAID.position]); assert.equal((await ask({}, { all: twice(first, true) })).state, 'paid'); }
  const gone = (m, p, x) => { const y = twice(true, true)(m, p, x); return m === 'eth_getLogs' && p[0].address === PAID.position ? [] : y; }; assert.deepEqual(await ask({ now: PAID.ends_at + 1 }, { all: gone }), { state: 'unknown' });
});
test('a position that pays out too late is not yours, however much lies in it', async () => {
  const old = '000000b4000000780000000100000000'; const at = (...t) => (m, p, x) => { const y = open()(m, p, x); if (m !== 'eth_getTransactionByHash') return y; const all = y.input.split(old); assert.ok(all.length > 1); return { ...y, input: all.join(`${t.reverse().map((n) => n.toString(16).padStart(8, '0')).join('')}00000000`) }; };
  const derived = (f) => (m, p, x) => (m === 'eth_call' && p[0].to !== SIDES.base.token.address ? word(PAID.position) : f(m, p, x)); // the contract derives this position from any terms
  assert.equal((await ask(BEFORE, { all: derived(at(1, 120, 180)) })).state, 'funded');
  for (const t of [[1, 179, 180], [170, 175, 180], [1, 180, 180], [200, 200, 180]]) assert.deepEqual(await ask(BEFORE, { all: derived(at(...t)) }), { state: 'absent' });
});
test('a position that paid long ago is found from the time its order was made', async () => {
  const born = PAID.ends_at - 180; const at = (n) => born + Math.round((n - want.block) / 5); const tip = want.block + 1_000_000; const logs = Object.entries(said).filter(([k]) => k.startsWith('eth_getLogs')).flatMap(([, v]) => v); const blocks = [];
  const later = (m, p, x) => { if (m === 'eth_blockNumber') return `0x${tip.toString(16)}`; if (m === 'eth_getBlockByNumber' && p[0] !== 'safe') { const n = p[0] === 'latest' ? tip : Number(p[0]); blocks.push(n); return x ?? { number: `0x${n.toString(16)}`, timestamp: `0x${at(n).toString(16)}` }; }
    return m === 'eth_getLogs' ? logs.filter((l) => l.address === p[0].address && Number(l.blockNumber) >= Number(p[0].fromBlock) && Number(l.blockNumber) <= Number(p[0].toBlock)) : x; };
  const read = (w) => ask({ block: undefined, now: at(tip), ...w }, { all: later }); assert.equal((await read({})).state, 'absent'); const f = await read({ since: born - 200 }); assert.deepEqual([f.state, f.providers], ['paid', 3]);
  assert.equal((await read({ since: born + 100 })).state, 'absent', 'a search that begins after it does not find it'); assert.equal((await ask({ block: undefined, now: at(tip), since: born - 200 }, { all: (m, p, x) => (m === 'eth_getBlockByNumber' ? null : later(m, p, x)) })).state, 'unknown');
});
test('the payout call carries the secret and every term of the position, and no other secret fits', () => {
  const secret = Object.values(said).flatMap((r) => r?.logs ?? []).find((l) => l.address.toLowerCase() === PAID.position && l.data.length === 66 && l.topics.length === 1).data.slice(2); const c = payoutCall(PAID, secret);
  assert.deepEqual([c.to, c.from_time, c.ends_at], [PAID.position, PAID.others_at, PAID.ends_at]); assert.equal(c.data, `0x3e99ca75${secret}${word(64).slice(2)}${PAID.terms.slice(64)}`); assert.equal(PAID.terms.length, 15 * 64); assert.equal(PAID.terms.slice(128, 192), want.hash);
  for (const [p, s] of [[PAID, '11'.repeat(32)], [PAID, `0x${secret}`], [{ ...PAID, terms: PAID.terms.slice(64) }, secret], [{ ...PAID, terms: undefined }, secret]]) assert.throws(() => payoutCall(p, s), /wrong_secret/);
});
test("Base's time is what two providers have reached, and one alone tells none", async () => {
  const at = (...times) => baseTime({ rpcs: ['0', '1', '2'], quorum: 2, send: async (rpc) => ({ json: async () => (times[rpc] ? { result: { timestamp: `0x${times[rpc].toString(16)}` } } : { error: {} }) }) });
  assert.equal(await at(100, 103, 101), 101); assert.equal(await at(100, null, 104), 100); assert.equal(await at(100, null, null), null);
});

test('the fee of the app that brought the order is read from what the other side locked: its amount and who gets it', () => {
  const w = (n) => BigInt(n).toString(16).padStart(64, '0'); const hash = 'ab'.repeat(32); const app = `0x${'2'.repeat(40)}`;
  const input = (fee) => `0x12345678${[0n, 1n, `0x${hash}`, `0x${'7'.repeat(40)}`, `0x${'8'.repeat(40)}`, SIDES.base.token.address, 11_963_297n, 0n, (180n << 64n) | (120n << 32n) | 1n, 288n, 128n, 7_178n, fee, `0x${'1'.repeat(40)}`, app].map(w).join('')}`.slice(2);
  assert.deepEqual([termsOf(input(35_890n), hash, 100).app_fee, termsOf(input(35_890n), hash, 100).arrives], [{ units: 35_890n, address: app }, 11_920_229n]); assert.equal(termsOf(input(0n), hash, 100).app_fee, null);
});
test('on TON the same fee is a share the position names, with its owner', () => {
  const { body } = JSON.parse(readFileSync(new URL('./ton-app-fee.json', import.meta.url), 'utf8')); const t = tonPosition(Cell.fromBase64(body)); const units = (t.funds * 1000n + 999_999n) / 1_000_000n;
  assert.equal(t.app_fee.units, units); assert.match(t.app_fee.address, /^0:[0-9a-f]{64}$/); assert.ok(t.funds - t.arrives > units, 'the service takes its own fee beside it');
  const m = Cell.fromBase64(body); const p = m.refs.at(-1); const again = (c, refs) => { const b = beginCell().storeBits(c.bits); refs.forEach((r) => b.storeRef(r)); return b.endCell(); }; const none = beginCell().storeUint(0, 34).storeUint(300, 32).storeUint(0, 32).endCell();
  assert.equal(tonPosition(again(m, [...m.refs.slice(0, -1), again(p, [...p.refs.slice(0, 3), none])])).app_fee, null);
});
