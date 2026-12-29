import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beginCell, Cell } from '@ton/core';
import { funded, orderOver, paysInTime, TON_CONTRACT, TON_INDEXES, tonKeysOf } from '../src/index.mjs';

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
test('of two positions under one hash the one that pays counts, whichever is listed first', async () => {
  const DEAD = `0:${'9'.repeat(64)}`; const at = (o, k) => (o[k]?.address ? { ...o, [k]: { ...o[k], address: DEAD } } : { ...o, [k]: DEAD });
  // the same lock once more, opening another position that never took it
  const twice = (first) => (j, url) => { if (url.includes(encodeURIComponent(DEAD))) return { transactions: [] }; const t = j.transactions.find((x) => op(x) === '0x7362d09c'); if (!t) return j;
    const dead = { ...structuredClone(t), out_msgs: t.out_msgs.map((m) => ((m.opcode ?? m.op_code) === '0xf240cd30' ? at(m, 'destination') : m)) }; return { transactions: first ? [dead, ...j.transactions] : [...j.transactions, dead] }; };
  for (const first of [true, false]) { const r = await ask({}, { all: twice(first) }); assert.deepEqual([r.state, r.position], ['paid', PAID.position]); const o = await ask(BEFORE, { all: (j, url) => { const k = twice(first)(j, url); return open(k); } }); assert.deepEqual([o.state, o.position], ['funded', PAID.position]); }
});
test('a position that pays out too late is not yours, however much lies in it', async () => {
  // the lock as recorded, its times written anew
  const timed = (first, others, back) => (cell) => { const p = cell.refs.at(-1); const s = p.refs[0].beginParse(); const terms = beginCell().storeBits(s.loadBits(32 + 256)).storeAddress(s.loadAddress()); s.skip(192); terms.storeUint(first, 64).storeUint(others, 64).storeUint(back, 64).storeSlice(s);
    const redo = (c, refs) => { const b = beginCell().storeBits(c.bits); for (const r of refs) b.storeRef(r); return b.endCell(); }; return redo(cell, [...cell.refs.slice(0, -1), redo(p, [terms.endCell(), ...p.refs.slice(1)])]); };
  const at = (...times) => (j) => { const k = open(j); for (const x of k.transactions) if (op(x) === '0x7362d09c') { const m = x.in_msg; if (m.raw_body) m.raw_body = timed(...times)(Cell.fromBoc(Buffer.from(m.raw_body, 'hex'))[0]).toBoc().toString('hex'); else m.message_content.body = timed(...times)(Cell.fromBase64(m.message_content.body)).toBoc().toString('base64'); } return k; };
  assert.equal((await ask(BEFORE, { all: at(1, 120, 180) })).state, 'funded');
  for (const t of [[1, 179, 180], [170, 175, 180], [1, 180, 180], [200, 200, 180]]) { assert.deepEqual(await ask(BEFORE, { all: at(...t) }), { state: 'absent' }); assert.equal(paysInTime(...t), false); }
});
test('a key of yours goes to its own index only, in a header, and nowhere without one', async () => {
  const seen = []; const send = async (url, o) => { seen.push([new URL(url).host, o.headers, o.redirect, url]); return { ok: true, json: async () => said[url] }; }; const run = async (tonKeys) => { seen.length = 0; await funded(want, { send, tonKeys }); return seen; };
  for (const [host, headers, redirect, url] of await run(tonKeysOf({ TONCENTER_API_KEY: 'one', TONAPI_KEY: 'two' }))) { assert.deepEqual(headers, host === 'toncenter.com' ? { 'x-api-key': 'one' } : { authorization: 'Bearer two' }); assert.equal(redirect, 'error'); assert.ok(!/one|two/.test(url)); }
  const free = await run(tonKeysOf({})); assert.deepEqual(new Set(free.map(([host]) => host)), new Set(['toncenter.com', 'tonapi.io'])); for (const [, headers] of free) assert.equal(headers, undefined);
});
test('a position that paid long ago is found from the time its order was made, by both indexes', async () => {
  const places = []; const late = (w, broken = false) => funded({ ...want, now: PAID.ends_at + 90_000, ...w }, { wait: 0, send: async (url) => {
    if (url.includes('start_utime=')) { places.push(url); return broken ? { ok: false, status: 400 } : { ok: true, json: async () => ({ transactions: [{ lt: '500' }] }) }; }
    const from = url.includes('sort=asc&start_lt=500') || url.includes('sort_order=asc&after_lt=499'); const [, own] = Object.entries(said).find(([u]) => new URL(u).host === new URL(url).host); return { ok: true, json: async () => (from ? structuredClone(own) : { transactions: [] }) };
  } });
  assert.equal((await late({})).state, 'absent'); assert.equal(places.length, 0); const since = PAID.ends_at - 400;
  const f = await late({ since }); assert.deepEqual([f.state, f.providers], ['paid', 2]); assert.ok(places[0].includes(`start_utime=${since}&`)); assert.deepEqual(await late({ since }, true), { state: 'unknown' });
  places.length = 0; await late({ since, now: since + 880 }); assert.equal(places.length, 0, 'a recent order is read from the newest steps, with no read more');
});
test('an order is over only when both indexes show that it was opened for this hash and told the service\'s contract to pay out', async () => {
  const ORDER = `0:${'3'.repeat(64)}`; const HASH = 'cd'.repeat(32); const PAYS = '0x18fd128c'; const OPENED = '0xf240cd30'; const seen = [];
  const body = (hash) => beginCell().storeUint(1, 32).storeRef(beginCell().storeUint(7, 8).storeRef(beginCell().storeUint(9, 32).storeBuffer(Buffer.from(hash, 'hex')).endCell()).endCell()).endCell();
  const center = ({ op: o = PAYS, to = TON_CONTRACT, bad = false, hash = HASH, by = TON_CONTRACT } = {}) => ({ transactions: [{ now: 2, hash: 'AA==', mc_block_seqno: 5, description: { aborted: bad }, in_msg: {}, out_msgs: [{ opcode: o, destination: to }] }, { now: 1, hash: 'AA==', mc_block_seqno: 5, in_msg: { source: by, opcode: OPENED, message_content: { body: body(hash).toBoc().toString('base64') } }, out_msgs: [] }] });
  const api = ({ op: o = PAYS, to = TON_CONTRACT, bad = false, hash = HASH, by = TON_CONTRACT } = {}) => ({ transactions: [{ utime: 2, hash: 'aa', success: !bad, in_msg: {}, out_msgs: [{ op_code: o, destination: { address: to } }] }, { utime: 1, hash: 'ab', success: true, in_msg: { source: { address: by }, op_code: OPENED, raw_body: body(hash).toBoc().toString('hex') }, out_msgs: [] }] });
  const over = (a, b) => orderOver({ order: ORDER, hash: HASH }, { wait: 0, send: async (url) => { seen.push(url); const j = url.includes('toncenter') ? a : b; return j ? { ok: true, json: async () => j } : { ok: false, status: 400, json: async () => ({}) }; } });
  assert.equal(await over(center(), api()), true); assert.ok(seen.every((u) => u.includes(encodeURIComponent(ORDER)))); assert.equal(await over(center(), null), false); assert.equal(await over(null, api()), false); assert.equal(await over({ transactions: [] }, { transactions: [] }), false);
  for (const wrong of [{ op: '0x2254c346' }, { to: ORDER }, { bad: true }, { hash: 'ce'.repeat(32) }, { by: ORDER }]) { assert.equal(await over(center(wrong), api()), false, JSON.stringify(wrong)); assert.equal(await over(center(), api(wrong)), false, JSON.stringify(wrong)); }
});
