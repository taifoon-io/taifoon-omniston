import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Address, Cell, loadMessage } from '@ton/core';
import { accountOf, checkOrder, quote, returnMessage, secretOf, SIDES, unitsOf } from '../src/index.mjs';

const big = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v]));
const ORDERS = JSON.parse(readFileSync(new URL('./orders.json', import.meta.url), 'utf8')).map((o) => ({ ...o, quote: big(o.quote) }));
const failed = (o, want = {}, q = {}, built = o.built) => checkOrder({ ...o.quote, ...q }, { ...o.want, ...want }, built).filter((c) => !c.ok).map((c) => c.check);

test('an order the live service built passes every check, both ways', () => {
  assert.deepEqual(ORDERS.map((o) => o.quote.from), ['ton', 'base']);
  for (const o of ORDERS) assert.deepEqual(failed(o), []);
});

test('an order that says anything else fails the check of that field', () => {
  for (const o of ORDERS) {
    const to = accountOf(o.quote.to, o.quote.to === 'ton' ? `0:${'7'.repeat(64)}` : `0x${'7'.repeat(40)}`); const mine = o.quote.from === 'ton' ? `0:${'8'.repeat(64)}` : `0x${'8'.repeat(40)}`;
    assert.deepEqual(failed(o, { recipient: to }), ['recipient']); assert.deepEqual(failed(o, { hash: 'ab'.repeat(32) }), ['hash']);
    assert.deepEqual(failed(o, {}, { gives: 1n }), ['gives']); assert.deepEqual(failed(o, {}, { funds: o.quote.funds + 1n }), ['funds']);
    assert.deepEqual(failed(o, { owner: mine }), [o.quote.from === 'ton' ? 'returns_to_owner' : 'owner']);
  }
});

test('changed or missing bytes never pass', () => {
  const [ton, base] = ORDERS;
  assert.ok(failed(ton, {}, {}, { messages: [] }).length === 8); assert.ok(failed(ton, {}, {}, { messages: [{ payload: 'zz' }] }).length >= 7);
  assert.ok(failed(ton, {}, {}, { messages: [...ton.built.messages, ...ton.built.messages] }).includes('one_message'));
  const ext = Buffer.from(base.built.order_extension, 'base64'); ext[ext.length - 1] ^= 1;
  assert.deepEqual(failed(base, {}, {}, { ...base.built, order_extension: ext.toString('base64') }), ['signature_covers_extension']);
  assert.ok(failed(base, {}, {}, {}).length === 8);
});

test('accounts and amounts are read in one form, or not at all', () => {
  assert.equal(accountOf('ton', 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs'), SIDES.ton.token.address);
  assert.deepEqual([accountOf('ton', '0x1'), accountOf('base', 'EQ'), accountOf('base', undefined)], [null, null, null]);
  assert.deepEqual(['100', '12.5', '0.000001', '0', '-1', '1.0000001', 'x', undefined].map((a) => unitsOf('ton', a)), [100_000_000n, 12_500_000n, 1n, null, null, null, null, null]);
  assert.deepEqual(secretOf(Buffer.alloc(32)).hash, '290decd9548b62a8d60345a988386fc84ba6bc95484008f6362f93160ef3e563');
  assert.notEqual(secretOf().secret, secretOf().secret);
});

/** a socket that answers a subscription with `events` */
const socket = (events) => () => { const ws = { close() {}, send() { for (const e of events) setTimeout(() => ws.onmessage?.({ data: JSON.stringify(e) }), 0); } }; setTimeout(() => ws.onopen(), 0); return ws; };
const event = (output_units, id = '1f') => ({ params: { result: { quote_updated: { quote_id: id, input_units: '100', output_units, protocol_fee_units: '1', order: { htlc_hashing_function: 'HASHING_FUNCTION_KECCAK256' } } } } });

test('the best price wins, a quote id has all its digits, and no price is a reason', async () => {
  const q = await quote('ton', 100n, { connect: socket([event('90'), event('95'), event('92')]), settleMs: 20 });
  assert.deepEqual([q.arrives, q.funds, q.cost, q.quote_id.length, q.sent_id], [95n, 96n, 5n, 64, '1f']);
  await assert.rejects(quote('ton', 100n, { connect: socket([{ params: { result: { no_quote: {} } } }]), waitMs: 20 }), /^Error: no_quote$/);
  await assert.rejects(quote('ton', 100n, { connect: socket([{ error: { message: 'busy' } }]) }), /^Error: busy$/);
  await assert.rejects(quote('ton', 100n, { connect: socket([]), waitMs: 20 }), /^Error: timeout$/);
});

// the body was run against the contract's mainnet code in a sandbox: refused at 299 s, the whole amount back to the owner at 301 s
test('the return message goes to the order alone, asks for its end and carries nothing else', () => {
  const order = `0:${'5'.repeat(64)}`; const m = loadMessage(Cell.fromBase64(returnMessage(order)).beginParse());
  assert.equal(m.info.type, 'external-in'); assert.ok(m.info.dest.equals(Address.parse(order))); assert.equal(m.init ?? null, null);
  const b = m.body.beginParse(); assert.deepEqual([b.loadUint(32), b.loadMaybeAddress(), b.loadUint(32), b.remainingBits, b.remainingRefs], [0x2114702d, null, 0, 0, 0]);
  assert.throws(() => returnMessage('0x1'), /no_order_address/);
});
