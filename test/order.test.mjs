import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { orderOf, TON_CONTRACT } from '../src/index.mjs';

// a real cross-chain order that was locked on TON, taken and completed (scripts/record-lock.mjs)
const { transaction, said } = JSON.parse(readFileSync(new URL('./lock.json', import.meta.url), 'utf8'));
/** TON's index as recorded, with `change` over each answer */
const read = (change = (x) => x, tx = transaction) => orderOf(tx, { send: async (url) => { const path = url.split('/v3/')[1]; const j = said[path]; return j ? { ok: true, json: async () => change(structuredClone(j), path) } : { ok: false, status: 500 }; } });
/** the order's own steps cut after `n`, newest first */
const after = (n) => (j) => (j.traces ? j : { transactions: j.transactions.slice(-n) });
const steps = (fn) => (j) => { for (const t of j.traces ?? []) for (const x of Object.values(t.transactions)) fn(x); return j; };

test('an order is found from its lock, with its owner, its hash and the time its money can go back', async () => {
  const o = await read(after(1)); assert.match(o.order, /^0:[0-9a-f]{64}$/); assert.notEqual(o.order, TON_CONTRACT); assert.match(o.hash, /^[0-9a-f]{64}$/); assert.match(o.recipient, /^0x[0-9a-f]{40}$/);
  assert.equal(o.returns_at - o.opened_at, 300); assert.notEqual(o.owner, o.order);
});
test('it is open until the other side takes it, and ended once it has run', async () => {
  assert.equal((await read(after(1))).state, 'open'); assert.equal((await read(after(2))).state, 'reserved'); assert.equal((await read()).state, 'ended');
  const refused = (j) => (j.traces ? j : { transactions: j.transactions.slice(-2).map((x) => (x.in_msg.opcode === '0x2254c346' ? { ...x, description: { aborted: true } } : x)) });
  assert.equal((await read(refused)).state, 'open', 'a step the contract refused changes nothing');
});
test('the money can go back from where it stands: the order itself while it is open, the contract that holds the run once it is reserved, 300 s after that', async () => {
  const open = await read(after(1)); assert.equal(open.return_to, open.order); const taken = await read(after(2)); const step = said[Object.keys(said).find((k) => k.startsWith('transactions?'))].transactions.find((x) => x.in_msg.opcode === '0x2254c346'); const half = step.out_msgs.find((m) => m.opcode === '0x6861eadb').destination.toLowerCase();
  assert.equal(taken.return_to, half); assert.notEqual(half, taken.order); assert.equal(taken.returns_at, step.now + 300); assert.equal((await read()).return_to, open.order);
  const bare = await read((j) => (j.traces ? j : { transactions: j.transactions.slice(-2).map((x) => ({ ...x, out_msgs: [] })) })); assert.deepEqual([bare.state, bare.return_to], ['reserved', null], 'a run nobody can place names no contract');
});
test('an order whose run failed still holds its money: it is open again, and its time counts from its opening', async () => {
  const rolled = (j) => (j.traces ? j : { transactions: [{ now: j.transactions.at(-1).now + 243, in_msg: { opcode: '0x7062b441' }, out_msgs: [], description: { aborted: false } }, ...j.transactions.slice(-2)] });
  const o = await read(rolled); assert.equal(o.state, 'open'); assert.equal(o.returns_at, o.opened_at + 300);
});
test('returned means the whole amount went back to the owner, and nothing less', async () => {
  // a real order whose run failed after 243 s and whose USDT went back 302 s after its opening
  const back = JSON.parse(readFileSync(new URL('./returned.json', import.meta.url), 'utf8'));
  const ask = (change = (x) => x) => orderOf(back.transaction, { send: async (url) => ({ ok: true, json: async () => change(structuredClone(back.said[url.split('/v3/')[1]])) }) });
  assert.equal((await ask()).state, 'returned');
  const pays = (fn) => (j) => { for (const t of j.traces ?? []) for (const x of Object.values(t.transactions)) if (x.in_msg.opcode === '0x18fd128c') x.out_msgs = fn(x.out_msgs); return j; };
  assert.equal((await ask(pays(() => []))).state, 'ended'); await assert.rejects(ask((j) => { for (const t of j.traces ?? []) for (const x of Object.values(t.transactions)) if (x.in_msg.opcode === '0x18fd128c') x.in_msg.opcode = '0x0'; return j; }), /ton_unread/);
});
test('returned counts for the wallet that paid the USDT in, also when another one opened the order', async () => {
  const back = JSON.parse(readFileSync(new URL('./returned-to-payer.json', import.meta.url), 'utf8')); // a real order: opened by one wallet, paid in by another, back with that one after 302 s
  const ask = (change = (x) => x) => orderOf(back.transaction, { send: async (url) => ({ ok: true, json: async () => change(structuredClone(back.said[url.split('/v3/')[1]])) }) }); assert.equal((await ask()).state, 'returned');
  const other = JSON.parse(readFileSync(new URL('./returned.json', import.meta.url), 'utf8')); const theirs = Object.values(other.said).flatMap((j) => j.traces ?? []).flatMap((t) => Object.values(t.transactions)).find((x) => x.in_msg?.opcode === '0x18fd128c').out_msgs;
  assert.equal((await ask((j) => { for (const t of j.traces ?? []) for (const x of Object.values(t.transactions)) if (x.in_msg?.opcode === '0x18fd128c') x.out_msgs = theirs; return j; })).state, 'ended', 'paid to somebody else');
});
test('no order: another contract or a lock that failed; a transaction the index does not show whole is no answer', async () => {
  assert.equal(await read(steps((x) => { if (x.account.toLowerCase() === TON_CONTRACT) x.account = `0:${'7'.repeat(64)}`; })), null);
  assert.equal(await read(steps((x) => { if (x.in_msg.opcode === '0xf240cd30') x.description.aborted = true; })), null);
  for (const change of [() => ({ traces: [] }), (j) => ({ traces: j.traces.map((t) => ({ ...t, is_incomplete: true, transactions: {} })) }), (j) => ({ traces: j.traces.map((t) => ({ ...t, trace_info: { trace_state: 'pending' } })) })]) await assert.rejects(read((j) => (j.traces ? change(j) : j)), /transaction_unread/);
  await assert.rejects(read(undefined, 'ab'.repeat(32)), /ton_unread/); await assert.rejects(read(undefined, 'x'), /no_transaction/);
});
test('messages the contract refused cannot hide where an order stands', async () => {
  const key = Object.keys(said).find((k) => k.startsWith('transactions?')); const { transactions } = said[key]; const junk = Array.from({ length: 150 }, (_, i) => ({ now: 1, hash: `junk${i}`, in_msg: { opcode: '0x00000001' }, out_msgs: [], description: { aborted: true } })); const all = [...junk, ...transactions.slice(-2)];
  const asked = []; const o = await orderOf(transaction, { send: async (url) => { const path = url.split('/v3/')[1]; if (!path.startsWith('transactions?')) return { ok: true, json: async () => structuredClone(said[path]) }; const q = new URLSearchParams(path.split('?')[1]); asked.push(q.get('limit')); const from = Number(q.get('offset') ?? 0); return { ok: true, json: async () => ({ transactions: structuredClone(all.slice(from, from + Number(q.get('limit')))) }) }; } });
  assert.equal(o.state, 'reserved'); assert.deepEqual(asked, ['20', '100', '100']);
});
