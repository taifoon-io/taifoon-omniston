import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { funded, TON_CONTRACT, TON_INDEXES } from '../src/index.mjs';

// a real position on TON that paid its recipient, as two indexes show it (scripts/record-ton.mjs)
const { want, said } = JSON.parse(readFileSync(new URL('./ton.json', import.meta.url), 'utf8')); const [A, B] = TON_INDEXES.map((i) => new URL(i.url(TON_CONTRACT, 1)).host);
/** both indexes as recorded; `lies[host](answer, url)` changes what one of them says, and null is an index that fails */
const ask = (w = {}, lies = {}) => funded({ ...want, ...w }, { wait: 0, send: async (url) => { const lie = lies[new URL(url).host] ?? lies.all; const j = structuredClone(said[url]); const x = lie ? lie(j, url) : j; return x ? { ok: true, json: async () => x } : { ok: false, status: 400 }; } });
const op = (x) => x.in_msg?.opcode ?? x.in_msg?.op_code; const without = (code) => (j) => ({ transactions: j.transactions.filter((x) => op(x) !== code) });
const PAID = await ask(); const BEFORE = { now: PAID.ends_at - 60 }; const open = without('0x18fd128c');

test('a position that paid reads paid, by both indexes, with the amount after the fees', () => {
  assert.equal(PAID.state, 'paid'); assert.equal(PAID.providers, 2); assert.equal(PAID.recipient, want.recipient); assert.ok(PAID.arrives > 0n && PAID.arrives < PAID.funds); assert.equal(PAID.ends_at - PAID.public_from, 60);
});
test('funded only while it is open and time is left', async () => {
  const f = await ask(BEFORE, { all: open }); assert.equal(f.state, 'funded'); assert.equal(f.posted, true); assert.equal(f.arrives, PAID.arrives);
  assert.equal((await ask({ now: PAID.ends_at }, { all: open })).state, 'ended');
  const refused = (j) => { const k = open(j); for (const x of k.transactions) if (op(x) === '0xf240cd30') { x.description = { aborted: true }; x.success = false; } return k; }; assert.equal((await ask(BEFORE, { all: refused })).state, 'empty', 'the position never took the lock');
});
test('a position of somebody else, with less money, another token or other code is not yours', async () => {
  for (const w of [{ recipient: `0:${'7'.repeat(64)}` }, { arrives: PAID.arrives + 1n }, { hash: 'ab'.repeat(32) }]) assert.deepEqual(await ask({ ...BEFORE, ...w }, { all: open }), { state: 'absent' });
  const token = (j) => { const k = open(j); for (const x of k.transactions) if (op(x) === '0x7362d09c') { if (x.in_msg.source.address) x.in_msg.source.address = `0:${'7'.repeat(64)}`; else x.in_msg.source = `0:${'7'.repeat(64)}`; } return k; }; assert.deepEqual(await ask(BEFORE, { all: token }), { state: 'absent' });
});
test('one index alone, or two that differ, prove nothing', async () => {
  assert.deepEqual(await ask(BEFORE, { [A]: open, [B]: () => null }), { state: 'unknown' }); assert.deepEqual(await ask(BEFORE, { [A]: open, [B]: () => ({ transactions: [] }) }), { state: 'unknown' });
  assert.deepEqual(await ask(BEFORE, { [A]: open }), { state: 'unknown' }, 'one says open, the other says paid');
});
