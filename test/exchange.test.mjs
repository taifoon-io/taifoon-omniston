import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkPlan, exchange, keepIn, keptIn, rawTransaction } from '../src/exchange.mjs';

const big = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v]));
const ORDERS = Object.fromEntries(JSON.parse(readFileSync(new URL('./orders.json', import.meta.url), 'utf8')).map((o) => { const quote = big(o.quote); return [quote.from, { ...o, quote }]; }));
const SECRET = '5e'.repeat(32); const TX = 'ef'.repeat(32); const HALF = `0:${'5'.repeat(64)}`; const SIGNATURE = `0x${'1b'.repeat(65)}`;
/** what the service answers to `plan`, from an order the live service built */
const planOf = ({ quote: q, built }) => ({ ok: true, id: 'a1', plan: { quote_id: q.quote_id, gives: String(q.gives), arrives: String(q.arrives), fee: String(q.fee), yours: String(q.yours ?? 0n), yours_pips: q.yours_pips ?? 0, start_by: q.start_by },
  sign: q.from === 'ton' ? { messages: built.messages.map((m) => ({ to: m.target_address, attach: String(m.send_amount), payload: m.payload })), valid_until: q.start_by } : { typed: JSON.parse(built.typed_data), extension: Buffer.from(built.order_extension, 'base64').toString('hex') } });
/** a service that answers from a script, a wallet, and a chain; time moves with every wait */
function world(from, { acts = ['wait', 'disclose', 'done'], position = {}, lock = { state: 'absent' }, answers = {}, paid = true, base = { state: 'unknown' }, order = { hash: ORDERS[from].want.hash, state: 'open', returns_at: ORDERS[from].quote.start_by, return_to: HALF }, chain = 0 } = {}) {
  const o = ORDERS[from]; const w = { now: o.quote.start_by - 200, asked: [], signed: 0, kept: [], told: [] };
  w.position = { state: 'funded', posted: true, arrives: o.quote.arrives, ends_at: w.now + 600, ...position }; w.order = order; let i = 0;
  w.call = async (name, body) => { w.asked.push([name, body]); if (answers[name]) { const a = answers[name](w); if (a instanceof Error) throw a; if (a) return a; } if (name === 'plan') return structuredClone(planOf(o)); if (name === 'next') return w.started ? { ok: true, act: { step: acts[Math.min(i++, acts.length - 1)] } } : { ok: false, reason: 'not_started' }; if (name === 'start') w.started = true; return { ok: true }; };
  w.run = (more = {}) => exchange({ from, units: o.quote.gives, least: o.quote.arrives, owner: o.want.owner, recipient: o.want.recipient, call: w.call, keep: (s) => { w.kept.push(structuredClone(s)); }, tell: (t) => w.told.push(t),
    sign: async () => { w.signed += 1; return from === 'ton' ? { transaction: TX } : { signature: SIGNATURE }; }, clock: () => w.now, sleep: async (ms) => { w.now += ms / 1000; }, io: { secretOf: () => ({ secret: SECRET, hash: o.want.hash }), funded: async () => (paid && w.names().includes('release') ? { state: 'paid' } : w.position), lockOf: async () => lock, lockOnBase: async () => base, orderOf: async () => w.order, orderOver: async () => w.order?.state === 'returned', time: async () => (chain === null ? null : w.now + chain) }, ...more });
  w.names = () => w.asked.map(([n]) => n).join(' '); return w;
}

test('a whole exchange, both ways: signed once, and the secret goes out once, after the wallet\'s own look at the chain', async () => {
  for (const from of ['ton', 'base']) {
    const w = world(from); const r = await w.run(); assert.deepEqual([r.ok, r.state, w.signed], [true, 'done', 1]); assert.equal(w.names(), 'plan start next next release');
    assert.ok(!JSON.stringify([w.asked.filter(([n]) => n !== 'release'), w.told, r]).includes(SECRET)); assert.equal(w.kept[0].signing, true); assert.equal(w.kept[0].secret, SECRET, 'kept before the wallet signs');
  }
});

test('money that is not locked for you, or not for long enough, keeps the secret in, also the second time', async () => {
  const at = ORDERS.ton.quote.start_by - 200; const over = { hash: ORDERS.ton.want.hash, state: 'returned' };
  for (const position of [{ state: 'unknown' }, { state: 'empty' }, { state: 'ended' }, { posted: false }, { arrives: ORDERS.ton.quote.arrives - 1n }, { ends_at: at + 59 }]) for (const state of [undefined, { released: true }]) {
    const w = world('ton', { acts: ['disclose', 'disclose', 'returned'], position, order: over }); w.started = Boolean(state); assert.equal((await w.run(state ? { state: { ...stateOf('ton'), transaction: TX, started: true, ...state } } : {})).state, 'returned'); assert.ok(!w.names().includes('release'), JSON.stringify(position, (_, v) => String(v)));
  }
  const w = world('base', { acts: ['disclose', 'returned'], position: { ends_at: ORDERS.base.quote.start_by - 200 + 119 }, base: { state: 'returned' } }); await w.run(); assert.ok(!w.names().includes('release'));
  for (const chain of [545, null]) { const slow = world('ton', { acts: ['disclose', 'returned'], order: over, chain }); await slow.run(); assert.ok(!slow.names().includes('release'), 'the chain\'s own time counts'); }
});
const stateOf = (from, more = {}) => { const o = ORDERS[from]; const p = planOf(o); return { id: 'a1', from, owner: o.want.owner, recipient: o.want.recipient, secret: SECRET, hash: o.want.hash, at: o.quote.start_by - 200, plan: p.plan, payload: from === 'ton' ? p.sign.messages[0].payload : null, signing: true, ...more }; };

test('no word of the service ends an exchange', async () => {
  for (const word of ['done', 'returned']) { const w = world('ton', { acts: [word], paid: false, position: { state: 'absent' } }); assert.equal((await w.run()).state, 'open'); assert.equal(w.kept.at(-1).ended, undefined); }
  for (const [base, state] of [[{ state: 'locked' }, 'open'], [{ state: 'unknown' }, 'open'], [{ state: 'absent', read_to: ORDERS.base.quote.start_by }, 'open'], [{ state: 'absent', read_to: ORDERS.base.quote.start_by + 61 }, 'not_sent'], [{ state: 'returned' }, 'returned']]) {
    const w = world('base', { base, position: { state: 'absent' }, answers: { next: () => ({ ok: false, reason: 'no_plan' }) } }); assert.equal((await w.run()).state, state, JSON.stringify(base)); assert.ok(w.asked.some(([n]) => n === 'start'));
  }
});

test('a service that falls silent leaves the owner the way back', async () => {
  const silent = { next: () => new Error('down'), start: () => new Error('down') }; const w = world('ton', { answers: silent, position: { state: 'absent' } }); assert.equal((await w.run()).state, 'open'); const back = w.told.find((t) => t.step === 'return'); assert.match(back.message, /^te6/);
  const cancel = { to: '0x1', data: '0x2', from_time: 1 }; const b = world('base', { answers: silent, position: { state: 'absent' }, base: { state: 'locked', cancel } }); await b.run(); assert.deepEqual(b.told.find((t) => t.step === 'locked').cancel, cancel);
  const hangs = world('ton', { answers: { next: () => new Promise(() => {}) }, position: { state: 'absent' }, order: { hash: ORDERS.ton.want.hash, state: 'returned' } }); assert.equal((await hangs.run({ limit: 1 })).state, 'returned');
});

test('the wallet gets what was checked and nothing else, and only its signature is kept', async () => {
  const extra = (from) => ({ plan: () => { const o = planOf(ORDERS[from]); o.plan.more = 1; o.sign.valid_until = 9e9; o.sign.gas = '1'; if (from === 'ton') o.sign.messages[0].stateInit = 'x'; else o.sign.typed.more = 1; return o; } });
  for (const from of ['ton', 'base']) { let got; const w = world(from, { answers: extra(from) }); const answer = from === 'ton' ? { transaction: `0x${TX.toUpperCase()}`, hash: 'other', from: 'x' } : { signature: SIGNATURE, from: 'x' }; assert.equal((await w.run({ sign: async (o) => { got = o; return answer; } })).state, 'done');
    assert.deepEqual(got, from === 'ton' ? { messages: planOf(ORDERS.ton).sign.messages, valid_until: ORDERS.ton.quote.start_by } : { typed: planOf(ORDERS.base).sign.typed }); const s = w.kept.at(-1); assert.deepEqual([s.from, s.hash, s.plan.more], [from, ORDERS[from].want.hash, undefined]); if (from === 'ton') assert.equal(s.transaction, TX); }
  assert.deepEqual(world('ton').told, []); const w = world('base'); await w.run(); assert.deepEqual(w.told[0], { step: 'signing', relies_on: ['payout_after_secret', 'return_of_taken_usdc'] });
});

test('a plan with other terms is not signed', async () => {
  const bad = (from, change) => { const o = planOf(ORDERS[from]); change(o); return { plan: () => o }; }; const { arrives } = ORDERS.ton.quote;
  for (const [from, change, check] of [['ton', (o) => { o.plan.arrives = String(arrives - 1n); }, 'least'], ['ton', (o) => { o.plan.gives = '1'; }, 'amount'], ['ton', (o) => { o.plan.yours_pips = 10_001; }, 'service_fee'], ['ton', (o) => { o.sign.messages[0].to = `0:${'6'.repeat(64)}`; }, 'own_token_wallet'], ['ton', (o) => { delete o.sign; }, 'readable'],
    ['base', (o) => { o.sign.approve = { to: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', data: `0x095ea7b3${'f'.repeat(128)}` }; }, 'approves_this_amount'], ['base', (o) => { o.sign.typed.message.maker = `0x${'7'.repeat(40)}`; }, 'owner'], ['base', (o) => { delete o.sign.extension; }, 'readable']]) {
    const w = world(from, { answers: bad(from, change) }); const r = await w.run(); assert.equal(r.reason, 'plan_failed_checks', check); assert.ok(r.failed.includes(check), `${check}: ${r.failed}`); assert.deepEqual([w.signed, w.kept.length], [0, 0]);
  }
  const o = ORDERS.base; const p = planOf(o); const word = (v) => BigInt(v).toString(16).padStart(64, '0'); p.sign.approve = { to: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', data: `0x095ea7b3${word('0xe7405facdedb2512e91f2886bdff13231343af5e')}${word(o.quote.gives)}` };
  assert.deepEqual(checkPlan({ from: 'base', units: o.quote.gives, least: 1n, ...o.want }, p, { now: o.quote.start_by - 200 }).filter((c) => !c.ok), []);
});

test('an exchange that was interrupted goes on and never signs twice', async () => {
  const w = world('ton'); await assert.rejects(w.run({ sign: async () => { throw new Error('power cut'); } }), /power cut/); const state = w.kept.at(-1); assert.equal(state.signing, true);
  const lock = { state: 'sent', transactions: ['ab'.repeat(32), TX] }; const found = world('ton', { lock }); const r = await found.run({ state }); assert.deepEqual([r.state, found.signed, found.kept.at(-1).transaction], ['done', 0, 'ab'.repeat(32)], 'its own lock is found'); assert.ok(found.now < ORDERS.ton.quote.start_by, 'at once, while the order runs');
  const none = world('ton'); assert.deepEqual([(await none.run({ state })).state, none.signed], ['not_sent', 0]); const unread = world('ton', { lock: { state: 'unknown' } }); assert.equal((await unread.run({ state })).state, 'open', 'unread is no end');
  const b = world('base'); assert.equal((await b.run({ state: stateOf('base') })).state, 'not_sent', 'no signature left'); assert.equal((await world('ton').run({ state: { ...state, ended: 'done' } })).state, 'done');
});

test('a wallet that names its message, or nothing, is paid all the same: the payment is found by its bytes', async () => {
  for (const answer of [{ normalizedHash: `0x${'cd'.repeat(32)}` }, { transaction: 'cd'.repeat(32) }, undefined]) {
    const w = world('ton', { lock: { state: 'sent', transactions: [TX] }, answers: { start: (x) => { x.started = x.asked.at(-1)[1].transaction === TX; return x.started ? { ok: true } : { ok: false, reason: 'transaction_unread' }; } } });
    assert.equal((await w.run({ sign: async () => answer })).state, 'done'); assert.ok(w.now < ORDERS.ton.quote.start_by); assert.equal(w.kept.at(-1).transaction, TX);
  }
});

test('an order as the wallet tools of TON take it', () => {
  const [m] = planOf(ORDERS.ton).sign.messages; const t = rawTransaction({ messages: [m], valid_until: 7 }, '0:ab'); assert.deepEqual([t.fromAddress, t.validUntil, t.messages[0].address, t.messages[0].amount], ['0:ab', 7, m.to, m.attach]); assert.equal(Buffer.from(t.messages[0].payload, 'base64').toString('hex'), m.payload);
});

test('a wrong transaction from the wallet does not hide the lock', async () => {
  const orders = (tx) => (tx === TX ? { hash: ORDERS.ton.want.hash, state: 'returned' } : null); const w = world('ton', { lock: { state: 'sent', transactions: ['ab'.repeat(32), TX] }, position: { state: 'absent' }, answers: { start: () => ({ ok: false, reason: 'transaction_unread' }) } });
  const r = await w.run({ sign: async () => ({ transaction: 'cd'.repeat(32) }), io: { secretOf: () => ({ secret: SECRET, hash: ORDERS.ton.want.hash }), funded: async () => ({ state: 'absent' }), lockOf: async () => ({ state: 'sent', transactions: ['ab'.repeat(32), TX] }), orderOf: async (tx) => orders(tx), orderOver: async () => true, time: async () => w.now } }); assert.equal(r.state, 'returned');
});

test('a service that repeats itself cannot keep the owner from their own look', async () => {
  const back = world('ton', { acts: ['disclose'], position: { state: 'absent' } }); await back.run(); assert.ok(back.told.some((t) => t.step === 'return' && t.message)); const paid = world('ton', { acts: ['disclose'] }); assert.equal((await paid.run()).state, 'done');
  const echo = world('ton', { acts: ['disclose', 'done'], answers: { release: () => ({ ok: false, reason: SECRET }), next: (w) => (w.names().includes('release') ? { ok: true, act: { step: SECRET, reason: SECRET } } : null) } }); await echo.run(); assert.ok(!JSON.stringify(echo.told).includes(SECRET));
});

test('the hash of the message in place of the transaction does not hide the lock, and an unread one is no end', async () => {
  const run = (lock) => { const w = world('ton', { answers: { next: () => new Error('down'), start: () => new Error('down') } }); return w.run({ sign: async () => ({ transaction: 'cd'.repeat(32) }), io: { secretOf: () => ({ secret: SECRET, hash: ORDERS.ton.want.hash }), funded: async () => ({ state: 'absent' }), lockOf: async (q) => { w.looked = q; return lock; }, time: async () => w.now, orderOver: async () => false,
    orderOf: async (tx) => { if (tx !== TX) throw new Error('transaction_unread'); return { hash: ORDERS.ton.want.hash, state: 'open', returns_at: 1, return_to: HALF }; } } }).then((r) => [r.state, w.told.some((t) => t.step === 'return'), w]); };
  const [state, told, w] = await run({ state: 'sent', transactions: [TX] }); assert.deepEqual([state, told, w.kept.at(-1).transaction], ['open', true, TX]); assert.equal(w.looked.since, ORDERS.ton.quote.start_by - 435, 'from the order, not from the clock'); assert.equal((await run({ state: 'absent' }))[0], 'open');
});

test('a provider that hangs does not hold the secret up', async () => {
  let reads = 0; const w = world('base', { acts: ['wait', 'wait', 'disclose'], paid: false }); const at = ORDERS.base.quote.start_by; w.now = at - 200; const state = stateOf('base', { signature: SIGNATURE.slice(2), started: true }); w.started = true; w.now = at + 61; w.position.ends_at = at + 300;
  const r = await w.run({ state, soon: 5, patience: 60, io: { funded: async () => { reads += 1; return w.position; }, lockOnBase: () => new Promise(() => {}), time: async () => w.now } }); assert.equal(r.state, 'open'); assert.ok(w.names().includes('release')); assert.ok(reads > 1);
});

test('money the other side took without paying is an alarm', async () => {
  for (const from of ['ton', 'base']) { const w = world(from, { acts: ['wait'], position: { state: 'absent' }, base: { state: 'ended' }, order: { hash: ORDERS.ton.want.hash, state: 'ended' } }); assert.equal((await w.run()).state, 'open'); assert.ok(w.told.some((t) => t.step === 'alarm' && t.reason === 'unpaid'), from); }
});

test('a lost answer is asked for again, and a refused plan is told', async () => {
  assert.equal((await world('ton').run({ tell: async () => { throw new Error('screen'); } })).state, 'done');
  let n = 0; const w = world('base', { answers: { start: () => (n++ < 2 ? new Error(SECRET) : null), release: () => (n++ < 4 ? { ok: false, reason: 'service_timeout' } : null) }, acts: ['disclose', 'disclose', 'disclose', 'done'] }); assert.equal((await w.run()).state, 'done'); assert.equal(w.signed, 1); assert.ok(!JSON.stringify(w.told).includes(SECRET));
  assert.equal((await world('ton', { answers: { plan: () => ({ ok: false, reason: 'no_quote' }) } }).run()).reason, 'no_quote'); assert.equal((await world('ton').run({ owner: 'x' })).reason, 'account'); await assert.rejects(world('ton').run({ keep: undefined }), /keep_missing/);
});

test('the state is one file for you alone, and a damaged one is an error', () => {
  const f = join(mkdtempSync(join(tmpdir(), 'exchange-')), 'a', 'state.json'); assert.equal(keptIn(f), undefined); keepIn(f)({ secret: SECRET }); assert.deepEqual(keptIn(f), { secret: SECRET }); assert.equal(statSync(f).mode & 0o777, 0o600); writeFileSync(f, '{'); assert.throws(() => keptIn(f), /state_unreadable/);
});
