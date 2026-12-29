import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Address, beginCell, Cell, loadMessage } from '@ton/core';
import { ATTACH_MOST, accountOf, checkOrder, quote, tonTokenWallet, returnMessage, secretOf, SIDES, unitsOf, follow } from '../src/index.mjs';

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
    assert.deepEqual(failed(o, { owner: mine }), o.quote.from === 'ton' ? ['own_token_wallet', 'returns_to_owner'] : ['owner']);
  }
});

test('changed or missing bytes never pass', () => {
  const [ton, base] = ORDERS;
  assert.ok(failed(ton, {}, {}, { messages: [] }).length === 11); assert.ok(failed(ton, {}, {}, { messages: [{ payload: 'zz' }] }).length >= 10);
  assert.ok(failed(ton, {}, {}, { messages: [...ton.built.messages, ...ton.built.messages] }).includes('one_message'));
  const ext = Buffer.from(base.built.order_extension, 'base64'); ext[ext.length - 1] ^= 1;
  assert.deepEqual(failed(base, {}, {}, { ...base.built, order_extension: ext.toString('base64') }), ['signature_covers_extension']);
  assert.ok(failed(base, {}, {}, {}).length === 9);
});

test('the message of an order from TON goes to the owner\'s own USDT wallet and attaches no more than it needs', () => {
  const [ton] = ORDERS; const [m] = ton.built.messages; const sent = (x) => failed(ton, {}, {}, { messages: [{ ...m, ...x }] });
  assert.deepEqual(sent({ target_address: `0:${'6'.repeat(64)}` }), ['own_token_wallet']); assert.deepEqual(sent({ target_address: undefined }), ['own_token_wallet']);
  assert.deepEqual(sent({ send_amount: String(ATTACH_MOST) }), []); for (const send_amount of [String(ATTACH_MOST + 1n), '0', '-1', 'x', undefined]) assert.deepEqual(sent({ send_amount }), ['attaches']);
  // Omniston's own contract and its USDT wallet, as the chain names them
  assert.equal(tonTokenWallet('0:f26cef3c97696bac09802d152aa6680413fb6ec64e75d05e18778c636d06710b'), '0:4d8c50cd4eabdb281c584edb5464dd8af5bc2c10e2ae01dadf787339c5368a4c');
});

/** a cell again, with `bits` put in at `at` and some of its refs replaced */
const recut = (c, { at = 0, bits = null, refs = {} }) => { const s = c.beginParse(); let b = beginCell(); if (bits) { b = b.storeBits(s.loadBits(at)).storeBits(bits); s.skip(bits.length); } b = b.storeBits(s.loadBits(s.remainingBits)); c.refs.forEach((r, i) => { b = b.storeRef(refs[i] ?? r); }); return b.endCell(); };
test('an order that sends the money elsewhere, or releases it by other code, fails the contract check', () => {
  const [ton, base] = ORDERS; const m = ton.built.messages[0]; const root = Cell.fromHex(m.payload); const order = root.refs[0]; const other = beginCell().storeUint(7, 32).endCell();
  const sent = (cell) => failed(ton, {}, {}, { messages: [{ ...m, payload: cell.toBoc().toString('hex') }] });
  const s = root.beginParse(); s.skip(96); s.loadCoins(); const at = root.bits.length - s.remainingBits; const elsewhere = beginCell().storeAddress(Address.parse(`0:${'6'.repeat(64)}`)).endCell().bits;
  assert.deepEqual(sent(recut(root, { at, bits: elsewhere })), ['contract']);
  assert.deepEqual(sent(recut(root, { refs: { 0: recut(order, { refs: { 1: other } }) } })), ['contract']);
  const [terms] = order.refs; assert.deepEqual(sent(recut(root, { refs: { 0: recut(order, { refs: { 0: recut(terms, { refs: { 0: recut(terms.refs[0], { refs: { 0: other } }) } }) } }) } })), ['contract']);
  const typed = JSON.parse(base.built.typed_data); typed.domain.verifyingContract = `0x${'6'.repeat(40)}`; assert.deepEqual(failed(base, {}, {}, { ...base.built, typed_data: JSON.stringify(typed) }), ['contract']);
});
test('a field of an order from Base counts only at its own place', () => {
  const [, base] = ORDERS; const ext = Buffer.from(base.built.order_extension, 'base64'); const changed = (f) => { const e = Buffer.from(ext); return failed(base, {}, {}, { ...base.built, order_extension: (f(e) ?? e).toString('base64') }).filter((c) => c !== 'signature_covers_extension'); };
  const at = (hex) => ext.indexOf(Buffer.from(hex, 'hex')); const hash = at(base.want.hash); const recipient = at(base.want.recipient.slice(2));
  assert.deepEqual(changed((e) => { e.fill(7, hash, hash + 32); return Buffer.concat([e, Buffer.from(base.want.hash, 'hex')]); }), ['hash'], 'our hash further back does not count');
  assert.deepEqual(changed((e) => { e.fill(7, recipient, recipient + 32); return Buffer.concat([e, Buffer.from(base.want.recipient.slice(2), 'hex')]); }), ['recipient']);
  assert.deepEqual(changed((e) => { e.writeUInt32BE(1, 32 + e.subarray(32).indexOf(Buffer.from('0000012c000000f0', 'hex'))); }), ['contract'], 'other times');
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
test('an open order comes without a status and is in progress', async () => {
  const says = (order) => follow('ton', '00ab', 'me', { connect: socket([{ params: { result: { order } } }]), waitMs: 5_000 });
  assert.equal((await says({ executions: [] })).status, 'TRADE_STATUS_IN_PROGRESS'); assert.equal((await says({ status: 'TRADE_STATUS_FULLY_FILLED' })).status, 'TRADE_STATUS_FULLY_FILLED');
});

// the body was run against the contract's mainnet code in a sandbox: refused at 299 s, the whole amount back to the owner at 301 s
test('the return message goes to the order alone, asks for its end and carries nothing else', () => {
  const order = `0:${'5'.repeat(64)}`; const m = loadMessage(Cell.fromBase64(returnMessage(order)).beginParse());
  assert.equal(m.info.type, 'external-in'); assert.ok(m.info.dest.equals(Address.parse(order))); assert.equal(m.init ?? null, null);
  const b = m.body.beginParse(); assert.deepEqual([b.loadUint(32), b.loadMaybeAddress(), b.loadUint(32), b.remainingBits, b.remainingRefs], [0x2114702d, null, 0, 0, 0]);
  assert.throws(() => returnMessage('0x1'), /no_order_address/);
});
