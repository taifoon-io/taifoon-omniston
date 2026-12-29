import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkPlan, exchange, keepIn, keptIn } from '../src/exchange.mjs';

const big = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v]));
const ORDERS = Object.fromEntries(JSON.parse(readFileSync(new URL('./orders.json', import.meta.url), 'utf8')).map((o) => { const quote = big(o.quote); return [quote.from, { ...o, quote }]; }));
const SECRET = '5e'.repeat(32); const TX = 'ef'.repeat(32); const SIGNATURE = `0x${'1b'.repeat(65)}`;
/** what the service answers to `plan`, from an order the live service built */
const planOf = ({ quote: q, built }) => ({ ok: true, id: 'a1', plan: { quote_id: q.quote_id, gives: String(q.gives), arrives: String(q.arrives), fee: String(q.fee), yours: String(q.yours ?? 0n), yours_pips: q.yours_pips ?? 0, start_by: q.start_by },
  sign: q.from === 'ton' ? { messages: built.messages.map((m) => ({ to: m.target_address, attach: String(m.send_amount), payload: m.payload })), valid_until: q.start_by } : { typed: JSON.parse(built.typed_data), extension: Buffer.from(built.order_extension, 'base64').toString('hex') } });
/** a service that answers from a script, a wallet, and a chain; time moves with every wait */
function world(from, { acts = ['wait', 'disclose', 'done'], position = {}, lock = { state: 'absent' }, answers = {} } = {}) {
  const o = ORDERS[from]; const w = { now: o.quote.start_by - 200, asked: [], signed: 0, kept: [], told: [] };
  w.position = { state: 'funded', posted: true, arrives: o.quote.arrives, ends_at: w.now + 600, ...position }; let i = 0;
  w.call = async (name, body) => { w.asked.push([name, body]); if (answers[name]) { const a = answers[name](w); if (a instanceof Error) throw a; if (a) return a; } if (name === 'plan') return structuredClone(planOf(o)); if (name === 'next') return w.started ? { ok: true, act: { step: acts[Math.min(i++, acts.length - 1)] } } : { ok: false, reason: 'not_started' }; if (name === 'start') w.started = true; return { ok: true }; };
  w.run = (more = {}) => exchange({ from, units: o.quote.gives, least: o.quote.arrives, owner: o.want.owner, recipient: o.want.recipient, call: w.call, keep: (s) => { w.kept.push(structuredClone(s)); }, tell: (t) => w.told.push(t),
    sign: async () => { w.signed += 1; return from === 'ton' ? { transaction: TX } : { signature: SIGNATURE }; }, clock: () => w.now, sleep: async (ms) => { w.now += ms / 1000; }, io: { secretOf: () => ({ secret: SECRET, hash: o.want.hash }), funded: async () => w.position, lockOf: async () => lock }, ...more });
  w.names = () => w.asked.map(([n]) => n).join(' '); return w;
}

test('a whole exchange, both ways: signed once, and the secret goes out once, after the wallet\'s own look at the chain', async () => {
  for (const from of ['ton', 'base']) {
    const w = world(from); const r = await w.run(); assert.deepEqual([r.ok, r.state, w.signed], [true, 'done', 1]); assert.equal(w.names(), 'plan start next next release next');
    assert.ok(!JSON.stringify([w.asked.filter(([n]) => n !== 'release'), w.told, r]).includes(SECRET)); assert.equal(w.kept[0].signing, true); assert.equal(w.kept[0].secret, SECRET, 'kept before the wallet signs');
  }
});

test('money that is not locked for you, or not for long enough, keeps the secret in', async () => {
  const at = ORDERS.ton.quote.start_by - 200; for (const position of [{ state: 'unknown' }, { state: 'empty' }, { posted: false }, { arrives: ORDERS.ton.quote.arrives - 1n }, { ends_at: at + 59 }]) { const w = world('ton', { acts: ['disclose', 'disclose', 'returned'], position }); assert.equal((await w.run()).state, 'returned'); assert.ok(!w.names().includes('release'), JSON.stringify(Object.keys(position))); }
  const w = world('base', { acts: ['disclose', 'returned'], position: { ends_at: ORDERS.base.quote.start_by - 200 + 119 } }); await w.run(); assert.ok(!w.names().includes('release'));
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
  const found = world('ton', { lock: { state: 'sent', transactions: [TX] } }); const r = await found.run({ state }); assert.deepEqual([r.state, found.signed], ['done', 0], 'its own lock is found'); assert.ok(found.now > ORDERS.ton.quote.start_by + 60);
  const none = world('ton'); assert.deepEqual([(await none.run({ state })).state, none.signed], ['not_sent', 0]); const unread = world('ton', { lock: { state: 'unknown' } }); assert.equal((await unread.run({ state })).state, 'open', 'unread is no end');
  const late = world('ton', { acts: ['disclose', 'done'], position: { state: 'unknown' } }); late.started = true; assert.equal((await late.run({ state: { ...state, transaction: TX, started: true, released: true } })).state, 'done'); assert.ok(late.names().includes('release'), 'a secret that may be out is given again');
  assert.equal((await world('ton').run({ state: { ...state, ended: 'done' } })).state, 'done');
});

test('a lost answer is asked for again, and a refused plan is told', async () => {
  assert.equal((await world('ton').run({ tell: async () => { throw new Error('screen'); } })).state, 'done');
  let n = 0; const w = world('base', { answers: { start: () => (n++ < 2 ? new Error(SECRET) : null), release: () => (n++ < 4 ? { ok: false, reason: 'service_timeout' } : null) }, acts: ['disclose', 'disclose', 'disclose', 'done'] }); assert.equal((await w.run()).state, 'done'); assert.equal(w.signed, 1); assert.ok(!JSON.stringify(w.told).includes(SECRET));
  assert.equal((await world('ton', { answers: { plan: () => ({ ok: false, reason: 'no_quote' }) } }).run()).reason, 'no_quote'); assert.equal((await world('ton').run({ owner: 'x' })).reason, 'account'); await assert.rejects(world('ton').run({ keep: undefined }), /keep_missing/);
});

test('the state is one file for you alone, and a damaged one is an error', () => {
  const f = join(mkdtempSync(join(tmpdir(), 'exchange-')), 'a', 'state.json'); assert.equal(keptIn(f), undefined); keepIn(f)({ secret: SECRET }); assert.deepEqual(keptIn(f), { secret: SECRET }); assert.equal(statSync(f).mode & 0o777, 0o600); writeFileSync(f, '{'); assert.throws(() => keptIn(f), /state_unreadable/);
});
