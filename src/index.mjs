// Omniston between TON and Base: the live price, an order built by the service, its bytes checked before anyone signs, and
// where an order stands. Nothing here holds a key, signs or sends. The secret that releases an order is made by `secretOf` on the caller's side;
// the service is given its hash only.
import { randomBytes } from 'node:crypto';
import { keccak_256 } from '@noble/hashes/sha3';
import { Address, Cell, beginCell, contractAddress, external, storeMessage } from '@ton/core';
import REGISTER from '../coord-lang/omniston.json' with { type: 'json' }; // imported, not read from a disk: a Worker or a browser has none
import FIXED from './orders.json' with { type: 'json' };

/** the two networks and their dollar tokens, vendored from the coord language (scripts/vendor.mjs) */
export const { sides: SIDES } = REGISTER;
export const other = (side) => (side === 'ton' ? 'base' : 'ton');
const URL_ = () => process.env.OMNISTON_URL ?? 'wss://omni-ws.ston.fi';
const COORD = () => process.env.TAIFOON_COORD ?? 'https://coord.taifoon.dev';
const EVM = /^0x[0-9a-fA-F]{40}$/; const KECCAK = 'HASHING_FUNCTION_KECCAK256';
const fail = (reason) => { throw new Error(reason); };
const need = (ok, reason) => ok || fail(reason);

/** an account on a side in one form, or null: raw for TON, lower case for Base */
export function accountOf(side, a) {
  if (side === 'base') return EVM.test(a ?? '') ? a.toLowerCase() : null;
  try { return Address.parse(String(a)).toRawString(); } catch { return null; } // reason: not an address
}
/** a decimal amount as token units, or null */
export function unitsOf(side, amount) {
  const d = SIDES[side].token.decimals; const m = new RegExp(`^(\\d{1,12})(?:\\.(\\d{1,${d}}))?$`).exec(String(amount ?? ''));
  const n = m ? BigInt(m[1] + (m[2] ?? '').padEnd(d, '0')) : 0n; return n > 0n ? n : null;
}
const asset = (side) => ({ [side]: { [side === 'ton' ? 'jetton' : 'erc20']: SIDES[side].token.address } });

/** one call of the service; `take` picks the answer out of each event, null = keep listening */
function ask(method, params, take, { waitMs = 15_000, settleMs = 0, better = () => true, connect = (u) => new WebSocket(u) } = {}) {
  return new Promise((ok, no) => {
    const ws = connect(URL_()); let best = null; let settle = null; let why = 'timeout';
    const end = (f, x) => { clearTimeout(total); clearTimeout(settle); ws.onmessage = ws.onerror = ws.onclose = null; ws.close(); f(x); };
    const finish = () => (best ? end(ok, best) : end(no, new Error(why)));
    const total = setTimeout(finish, waitMs);
    ws.onerror = ws.onclose = () => { why = 'unreachable'; finish(); };
    ws.onopen = () => ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: `stonfi.omni.v1beta8.${method}`, params }));
    ws.onmessage = ({ data }) => {
      let m; try { m = JSON.parse(data); } catch { return end(no, new Error('unreadable')); }
      if (m?.error) return end(no, new Error(m.error.message ?? 'refused'));
      let got; let first; try { got = take(m); first = got && got !== 'no_quote' && better(got, best); } catch { return end(no, new Error('unreadable')); } // reason: an answer of another shape ends this call, never the process
      if (got === 'no_quote') why = 'no_quote'; else if (first) best = got;
      if (best && !settleMs) return finish();
      if (best) settle ??= setTimeout(finish, settleMs);
      return undefined;
    };
  });
}

/** a fee of yours on an order, as the service takes it: `pips` in millionths of what arrives, in steps of ten and at most 1 %, for an `address` on the side it arrives at */
function feeParams(from, fee) {
  if (!fee) return {};
  const address = accountOf(other(from), fee.address); need(address && Number.isInteger(fee.pips) && fee.pips > 0 && fee.pips <= 10_000 && fee.pips % 10 === 0, 'fee_terms');
  return { integrator_address: { [other(from)]: address }, integrator_fee_pips: fee.pips };
}
/**
 * The best live price of moving `units` from a side to the other. With `yours`, { address, pips }, the price holds a fee of yours: what arrives is smaller
 * by it. The order funds it, but what the owner signs
 * does not name your address: the position of the other side does, and `funded` reads it there as `app_fee`, before any secret is out.
 */
export async function quote(from, units, { yours, ...io } = {}) {
  const q = await ask('QuoteRpc.Quote', { input_asset: asset(from), output_asset: asset(other(from)), input_units: String(units), settlement_params: [{ order: {} }], ...feeParams(from, yours) },
    (m) => { const r = m.params?.result; return r?.quote_updated ?? (r?.no_quote ? 'no_quote' : null); }, { settleMs: 1_000, better: (a, b) => !b || BigInt(a.output_units) >= BigInt(b.output_units), ...io });
  return { ...quoteOf(from, q), yours_pips: yours?.pips ?? 0 };
}
/** the service's quote as this package reads it (pure) */
export function quoteOf(from, q) {
  const yours = BigInt(q.integrator_fee_units ?? 0); const fee = BigInt(q.protocol_fee_units ?? 0) + yours; const gives = BigInt(q.input_units); const arrives = BigInt(q.output_units);
  need(q.order?.htlc_hashing_function === KECCAK, 'unknown_hash_function'); need(/^[0-9a-f]{1,64}$/.test(q.quote_id), 'unreadable');
  return { quote_id: q.quote_id.padStart(64, '0'), sent_id: q.quote_id, from, to: other(from), gives, arrives, funds: arrives + fee, fee, yours, cost: gives - arrives, seconds: Number(q.estimated_settlement_duration ?? 0),
    ton_gas: from === 'ton' ? BigInt(q.estimated_gas_consumption ?? 0) : 0n, start_by: Number(q.order.trade_start_deadline ?? 0) };
}

/** a fresh secret and the hash that locks an order to it. Keep the secret until your own read shows your side funded; then it releases both */
export const secretOf = (secret = randomBytes(32)) => ({ secret: Buffer.from(secret).toString('hex'), hash: Buffer.from(keccak_256(secret)).toString('hex') });

/** the order the service builds for a quote: { owner, recipient, hash } → what the owner would sign, unsigned */
export async function build(q, { owner, recipient, hash }, io) {
  const p = { quote_id: q.sent_id, owner_src_address: { [q.from]: owner }, trader_dst_address: { [q.to]: recipient }, htlc_secrets: { provided: { hashes: [Buffer.from(hash, 'hex').toString('base64')] } } };
  return ask(q.from === 'ton' ? 'TonRpc.BuildEscrowTransfer' : 'EvmRpc.BuildOrderPayload', p, (m) => (m.id === 1 ? m.result : null), io);
}

/** the parts of an order the service never changes: the extension of one from Base, and one from TON whole */
const TON_ORDER = Cell.fromHex(FIXED.ton);
/** an order can be taken for this long after it begins (Base), and its quote ends at most this far ahead */
const LIFE_S = 315;
const share = (units, pips) => (units * BigInt(pips) + 999_999n) / 1_000_000n; const servicePips = (q) => 300 + (q.yours_pips ?? 0) / 10;
/** the fees of an order by its own terms: 0.03 % and a tenth of yours for the service, and yours */
const feeOf = (q) => share(q.funds, servicePips(q)) + share(q.funds, q.yours_pips ?? 0);
/** a cell again with `hex` written over it at bit `at`, and other refs */
const over = (cell, at, hex, refs = cell.refs) => { const s = cell.beginParse(); let b = beginCell().storeBits(s.loadBits(at)).storeBuffer(Buffer.from(hex, 'hex')); s.skip(hex.length * 4); b = b.storeBits(s.loadBits(s.remainingBits)); refs.forEach((r) => { b = b.storeRef(r); }); return b.endCell(); };
/** the whole body of an order from TON as it has to be for these terms: any other bit, field or cell gives another one (pure) */
function tonBody(q, { owner, recipient, hash }) {
  const [terms, code, back] = TON_ORDER.refs; const [source] = terms.refs; const [condition, lock] = source.refs; const me = owner.slice(2);
  const target = beginCell().storeUint(8453, 64).storeBuffer(Buffer.from(SIDES.base.token.address.slice(2), 'hex')).storeBuffer(Buffer.from(recipient.slice(2), 'hex')).storeCoins(q.funds).endCell();
  const fees = beginCell().storeUint(0, 34).storeUint(servicePips(q), 32).storeUint(0, 32).endCell();
  const locked = over(source, 0, '', [condition, over(lock, 32, hash, [over(lock.refs[0], 11, me)])]);
  const order = over(over(TON_ORDER, 32, q.quote_id), 300, me, [over(terms, 0, '', [locked, target]), code, over(back, 278, me), fees]);
  return beginCell().storeUint(0x0f8a7ea5, 32).storeUint(BigInt(`0x${q.quote_id.slice(-16)}`), 64).storeCoins(q.gives).storeAddress(Address.parse(TON_CONTRACT)).storeAddress(Address.parse(owner)).storeBit(0).storeCoins(FORWARDS).storeBit(1).storeRef(order).endCell();
}
/** the Gram an order from TON hands on to the service's contract, in nanogram */
const FORWARDS = 300_000_000n;
const ORDER_FIELDS = 'uint256 salt,address maker,address receiver,address makerAsset,address takerAsset,uint256 makingAmount,uint256 takingAmount,uint256 makerTraits'; const DOMAIN_FIELDS = 'string name,string version,uint256 chainId,address verifyingContract';
/** whether an order from Base is, as a whole, the one these terms make: its number is free, it ends within 30 s of its quote's end, its price clock starts
 *  within 30 s, and nothing else may differ (pure) */
function baseSame(q, { owner, recipient, hash }, t, ext) {
  const fields = (l) => l.map((f) => `${f.type} ${f.name}`).join(','); const at = (n) => n.toString(16).padStart(8, '0'); const m = t.message; const traits = BigInt(m.makerTraits); const nonce = (traits >> 120n) & 0xffffffffffn; const end = Number((traits >> 80n) & 0xffffffffffn); const start = end - LIFE_S;
  const opens = ext.readUInt32BE(ext.indexOf(Buffer.from(BASE_CONTRACT.slice(2), 'hex')) + 27); const fee = `${((q.yours_pips ?? 0) / 10).toString(16).padStart(4, '0')}64${Math.floor(servicePips(q) / 10).toString(16).padStart(4, '0')}`;
  const whole = FIXED.base.extension.replaceAll('{opens}', at(opens)).replaceAll('{fee}', fee).replace('{start}', at(start)).replace('{hash}', hash).replace('{recipient}', recipient.slice(2)).replace('{quote}', q.quote_id);
  const want = { salt: BigInt(`0x${Buffer.from(keccak_256(ext)).subarray(12).toString('hex')}`), maker: owner, receiver: FIXED.base.receiver, makerAsset: SIDES.base.token.address, takerAsset: FIXED.base.taker_asset, makingAmount: q.gives, takingAmount: q.funds, makerTraits: (BigInt(`0x${FIXED.base.flags}`) << 200n) | (nonce << 120n) | (BigInt(end) << 80n) };
  return end >= q.start_by && end <= q.start_by + 30 && ext.toString('hex') === whole && opens >= start && opens <= start + 30 && t.primaryType === 'Order' && Object.keys(t.types).sort().join() === 'EIP712Domain,Order' && fields(t.types.Order) === ORDER_FIELDS && fields(t.types.EIP712Domain) === DOMAIN_FIELDS
    && Object.keys(t.domain).length === 4 && t.domain.name === '1inch Limit Order Protocol' && t.domain.version === '4' && Number(t.domain.chainId) === 8453 && String(t.domain.verifyingContract).toLowerCase() === BASE_ORDERS && Object.keys(m).length === 8 && Object.entries(want).every(([k, v]) => String(m[k]).toLowerCase() === String(v));
}

/**
 * What an order's bytes say, against what was asked: [{ check, ok }]. Read from the bytes alone, never from the service's description (pure). The single
 * checks name a field that is wrong; `nothing_else` builds the whole order again from your terms and fails for any other difference. `now` in unix seconds.
 */
export function checkOrder(q, { owner, recipient, hash }, built, { now = Date.now() / 1000 } = {}) {
  const out = []; const say = (check, ok) => out.push({ check, ok: ok === true });
  const read = (f) => { try { return f(); } catch { return null; } }; // reason: bytes of another shape hold nothing to check, so every check of them fails
  say('time', q.start_by > now && q.start_by <= now + LIFE_S); say('fee', q.fee === feeOf(q) && (q.yours ?? 0n) === share(q.funds, q.yours_pips ?? 0));
  if (q.from === 'ton') {
    const o = built.messages?.length === 1 ? read(() => tonOrder(built.messages[0].payload)) : null;
    const m = built.messages?.[0]; say('nothing_else', built.messages?.length === 1 && read(() => Cell.fromHex(m.payload).equals(tonBody(q, { owner, recipient, hash })))); const attach = read(() => BigInt(m.send_amount));
    say('one_message', built.messages?.length === 1); say('own_token_wallet', Boolean(m) && accountOf('ton', m.target_address) === read(() => tonTokenWallet(owner))); say('attaches', attach !== null && attach > 0n && attach <= ATTACH_MOST);
    say('contract', o?.to === TON_CONTRACT && o.code === ORDER_CODE && o.condition === ORDER_CONDITION);
    say('gives', o?.gives === q.gives); say('funds', o?.funds === q.funds); say('token', o?.token === SIDES.base.token.address && o?.chain === 8453n);
    say('recipient', o?.recipient === recipient); say('hash', o?.hash === hash); say('returns_to_owner', Boolean(o) && o.owners.every((a) => a === owner)); say('quote', o?.quote_id === q.quote_id);
    return out;
  }
  const t = read(() => JSON.parse(built.typed_data)); const m = t?.message ?? {}; const ext = Buffer.from(built.order_extension ?? '', 'base64'); const low = (v) => String(v ?? '').toLowerCase();
  const e = read(() => orderExtension(ext)); say('contract', low(t?.domain?.verifyingContract) === BASE_ORDERS && e?.contract === BASE_CONTRACT && e.times === BASE_TIMES);
  say('network', Number(t?.domain?.chainId) === Number(SIDES.base.network.split(':')[1])); say('owner', low(m.maker) === owner); say('token', low(m.makerAsset) === SIDES.base.token.address);
  say('gives', String(m.makingAmount) === String(q.gives)); say('funds', String(m.takingAmount) === String(q.funds));
  // the order's salt carries the hash of the extension, so a signature on the order also fixes the recipient and the secret's hash
  say('signature_covers_extension', ext.length > 0 && read(() => (BigInt(m.salt) & ((1n << 160n) - 1n)) === BigInt(`0x${Buffer.from(keccak_256(ext)).subarray(12).toString('hex')}`)));
  say('recipient', e?.recipient === recipient && e.token === SIDES.ton.token.address); say('hash', e?.hash === hash); say('nothing_else', read(() => baseSame(q, { owner, recipient, hash }, t, ext)));
  return out;
}

/** the most Gram a message may attach, in nanogram: the service asks for 0.4 and names 0.12 as the likely use; the rest comes back to the owner's wallet */
export const ATTACH_MOST = 500_000_000n;
/** the code of every USDT wallet on TON: a pointer to the one copy the chain keeps */
const USDT_WALLET_CODE = Cell.fromHex('b5ee9c72010101010023000842028f452d7a4dfd74066b682365177259ed05734435be76b5fd4bd5d8af2b7c3d68');
/** where an owner's USDT stands on TON, computed from the owner alone (pure): a message of an order goes there and nowhere else */
export const tonTokenWallet = (owner) => contractAddress(0, { code: USDT_WALLET_CODE, data: beginCell().storeUint(0, 4).storeCoins(0).storeAddress(Address.parse(owner)).storeAddress(Address.parse(SIDES.ton.token.address)).endCell() }).toRawString();

/** the 1inch order contract on Base that a signed order names, and that the USDC is approved to */
export const BASE_ORDERS = '0xe7405facdedb2512e91f2886bdff13231343af5e';
/** when a position of an order from Base may be paid out and returned, for both sides: other times could hold the money for longer */
const BASE_TIMES = '000000b400000078000000010000012c000000f00000007800000001';
/** the code of an order on TON and the condition it releases the USDT on, as the hashes of their cells: every order carries both, so another code could release it to anybody */
const ORDER_CODE = '9e77cb9e8fd7406d4e85e5f57378eb51e51b862424cf988306c783d50ade697a'; const ORDER_CONDITION = 'f6edbc76e6fbcd6bac573cb942401a3d9198ee9605f9403b0f5c8081259210e5';

/** what the signed extension of an order from Base says, each field read at its own place: eight offsets, then the parts they end (pure) */
function orderExtension(ext) {
  const end = (i) => ext.readUInt32BE(28 - 4 * i); const body = ext.subarray(32); const post = body.subarray(end(6), end(7)); const rest = body.subarray(end(7)); const last = post.subarray(-160); const hex = (b) => b.toString('hex');
  need(end(6) === end(5) && post.length >= 180, 'no_escrow'); // nothing else is called before the escrow opens
  return { contract: `0x${hex(post.subarray(0, 20))}`, hash: hex(last.subarray(0, 32)), times: hex(last.subarray(-28)), token: `${rest[0]}:${hex(rest.subarray(1, 33))}`, recipient: `${rest[33]}:${hex(rest.subarray(34, 66))}` };
}

/** the fields of a TON order, by their place in its cells */
export function tonOrder(payload) {
  const root = Cell.fromHex(payload); const s = root.beginParse(); need(s.loadUint(32) === 0x0f8a7ea5, 'not_a_transfer'); s.skip(64);
  const gives = s.loadCoins(); const to = s.loadAddress().toRawString(); const response = s.loadAddress().toRawString();
  const order = root.refs[0]; const { owners, ...terms } = orderTerms(order); const cell = (c) => c.hash().toString('hex');
  return { to, code: cell(order.refs[1]), condition: cell(order.refs[0].refs[0].refs[0]), gives, ...terms, owners: [response, ...owners] };
}
/** the terms of a cross-chain order's own cell, as the wallet sends it and as the service's contract takes it (pure) */
function orderTerms(order) {
  const [terms, , back] = order.refs; const [source, target] = terms.refs; const lock = source.refs[1];
  const at = (cell, i) => { const b = cell.beginParse(); b.skip(i); return b; }; const own = (cell, i) => `0:${at(cell, i).loadBuffer(32).toString('hex')}`;
  const d = target.beginParse();
  return { quote_id: at(order, 32).loadBuffer(32).toString('hex'), hash: at(lock, 32).loadBuffer(32).toString('hex'), owners: [own(order, 300), own(lock.refs[0], 11), own(back, 278)],
    chain: d.loadUintBig(64), token: `0x${d.loadBuffer(20).toString('hex')}`, recipient: `0x${d.loadBuffer(20).toString('hex')}`, funds: d.loadCoins() };
}

/** Omniston's contract on TON: it takes the USDT and opens one contract per order */
export const TON_CONTRACT = '0:f26cef3c97696bac09802d152aa6680413fb6ec64e75d05e18778c636d06710b';
const OP = { taken: '0x7362d09c', opened: '0xf240cd30', reserved: '0x2254c346', half: '0x6861eadb', pays_out: '0x18fd128c' }; const RUNS_FOR = 300; const PAYS = 0x0f8a7ea5; const low = (a) => String(a ?? '').toLowerCase();
/** your own keys for the two indexes of TON, when you have them: without one each answers about one read a second, and TonAPI a limited number a day */
export const tonKeysOf = (env = process.env) => ({ 'toncenter.com': env.TONCENTER_API_KEY, 'tonapi.io': env.TONAPI_KEY });
const KEY_HEADER = { 'toncenter.com': (key) => ({ 'x-api-key': key }), 'tonapi.io': (key) => ({ authorization: `Bearer ${key}` }) };
/** what one read of an index is sent with: the key goes to that index alone, in a header, and follows no redirect */
const tonAsk = (url, keys = tonKeysOf()) => { const { host } = new URL(url); const key = keys[host]; return { signal: AbortSignal.timeout(20_000), ...(key ? { headers: KEY_HEADER[host](key), redirect: 'error' } : {}) }; };
async function tonIndex(path, { send = fetch, wait = 1_200, tonKeys } = {}) {
  const url = `https://toncenter.com/api/v3/${path}`;
  for (let i = 0; i < 8; i++) {
    const r = await send(url, tonAsk(url, tonKeys)); if (r.ok) return r.json(); if (r.status !== 429) break;
    await new Promise((done) => { setTimeout(done, wait); }); // the public limit is one read a second
  }
  return fail('ton_unread');
}
/** whether the step that ended an order sent the whole amount of its lock back to the wallet that paid it in: another one may have opened the order */
async function wentBack(end, { order, taken }, io) {
  const steps = Object.values((await tonIndex(`traces?include_actions=false&tx_hash=${Buffer.from(end.hash, 'base64').toString('hex')}`, io)).traces?.[0]?.transactions ?? {});
  const paid = steps.find((x) => low(x.account) === TON_CONTRACT && low(x.in_msg?.source) === order && x.in_msg.opcode === OP.pays_out && !x.description?.aborted) ?? fail('ton_unread');
  const amount = (body, i) => { const s = Cell.fromBase64(body).beginParse(); s.skip(i); return [s.loadCoins(), s.loadAddress().toRawString()]; }; const [locked, payer] = amount(taken.in_msg.message_content.body, 96);
  return paid.out_msgs.some((m) => Number(m.opcode) === PAYS && ((x) => x[1] === payer && x[0] === locked)(amount(m.message_content.body, 96)));
}
/**
 * The order a lock on TON opened, from the hash of the lock's transaction: its contract, its terms and where it stands: `open` (nobody took it, or
 * a run failed), `reserved` (the other side is at it), `returned` (all of its
 * USDT went back to the wallet that paid it in) or `ended` (its USDT was paid on). From `returns_at` on, `returnMessage(return_to)` pays the USDT back: `return_to` is
 * the order's own contract while it is open, and the one that holds the run once the other side reserved it, 300 s after that. Null when the
 * transaction opened no order; a transaction the index does not show whole ends in `transaction_unread`, so a lock is never taken for none. One index says this, and a wrong word costs nothing: the message can pay the order's owner only.
 */
export async function orderOf(transaction, io) {
  if (!/^[0-9a-f]{64}$/.test(transaction)) fail('no_transaction');
  const t = (await tonIndex(`traces?include_actions=false&tx_hash=${transaction}`, io)).traces?.[0]; if (!t || t.is_incomplete || t.trace_info?.trace_state === 'pending') fail('transaction_unread'); const steps = Object.values(t.transactions ?? {});
  const taken = steps.find((x) => low(x.account) === TON_CONTRACT && x.in_msg?.opcode === OP.taken); const first = steps.find((x) => low(x.in_msg?.source) === TON_CONTRACT && x.in_msg.opcode === OP.opened && !x.description?.aborted);
  if (!taken || !first) return null;
  let terms; try { terms = orderTerms(Cell.fromBase64(taken.in_msg.message_content.body).refs.at(-1)); } catch { return null; } // reason: an order within TON has other cells
  const { owners, ...rest } = terms; const order = low(first.account);
  // anyone may send the order's contract messages it refuses, so its steps are read back to the one that opened it
  const path = (n, skip) => `transactions?limit=${n}&sort=desc&account=${encodeURIComponent(order)}${skip ? `&offset=${skip}` : ''}`; const { transactions } = await tonIndex(path(20, 0), io); let more = transactions.length === 20;
  while (more && !transactions.some((x) => x.hash === first.hash)) { if (transactions.length > 2_000) fail('ton_unread'); const next = (await tonIndex(path(100, transactions.length), io)).transactions; transactions.push(...next); more = next.length === 100; }
  const ran = transactions.filter((x) => !x.description?.aborted); const last = ran[0] ?? first;
  // an order is over only when it told the service's contract to pay its USDT out; after a run that failed it still holds it
  const end = ran.find((x) => x.out_msgs?.some((m) => m.opcode === OP.pays_out && low(m.destination) === TON_CONTRACT));
  const state = end ? (await wentBack(end, { order, taken }, io) ? 'returned' : 'ended') : last.in_msg?.opcode === OP.reserved ? 'reserved' : 'open'; const run = state === 'reserved' ? low(last.out_msgs?.find((m) => m.opcode === OP.half)?.destination) || null : null;
  return { order, owner: owners[0], ...rest, opened_at: first.now, returns_at: (run ? last.now : first.now) + RUNS_FOR, return_to: state === 'reserved' ? run : order, state };
}

/**
 * The message that ends an order on TON which did not run, as a base64 BOC for any TON node. It needs no signature and anyone may send it: the
 * order's contract takes it only once its time is over (300 s, and the same after a rolled-back run) and pays its owner back, never anyone else.
 */
export function returnMessage(order) {
  const to = accountOf('ton', order); if (!to) fail('no_order_address');
  const body = beginCell().storeUint(0x2114702d, 32).storeAddress(null).storeUint(0, 32).endCell();
  return beginCell().store(storeMessage(external({ to: Address.parse(to), body }))).endCell().toBoc().toString('base64');
}

/** where an order stands: the service's own words for it. It is no proof that your side is funded: read that on the chain yourself.
 *  The service leaves out a status that is its first one, so an order it knows without a status is in progress */
export async function follow(from, quote_id, trader, io) {
  const o = await ask('OrderRpc.Track', { quote_id: quote_id.replace(/^0+/, ''), trader_address: { [from]: trader } }, (m) => m.params?.result?.order ?? null, io);
  return o && { status: 'TRADE_STATUS_IN_PROGRESS', ...o };
}

/** a public read of the Taifoon API */
export async function coord(path) {
  const r = await fetch(`${COORD()}${path}`, { signal: AbortSignal.timeout(30_000) }); const j = await r.json().catch(() => null); // reason: an answer that is no JSON is named by its status
  return j ?? fail(`http_${r.status}`);
}

// ── the side on Base, read from the chain ──
/** Omniston's order contract on Base; its source is public (sourcify, chain 8453) */
export const BASE_CONTRACT = '0xaca3e2f9b61a44892926bc6c3e104192e7d1c3cd';
const topic = (sig) => `0x${Buffer.from(keccak_256(sig)).toString('hex')}`;
const TERMS = '(bytes32,bytes32,uint256,uint256,uint256,uint256,uint256,uint256,bytes)';
const SIG = { created: topic('DstEscrowCreated(address,bytes32,uint256)'), paid: topic('EscrowWithdrawal(bytes32)'), cancelled: topic('EscrowCancelled()'), address: topic(`addressOfEscrowDst(${TERMS})`).slice(0, 10), balance: topic('balanceOf(address)').slice(0, 10), allowance: topic('allowance(address,address)').slice(0, 10), approve: topic('approve(address,uint256)').slice(0, 10) };
const word = (n) => BigInt(n).toString(16).padStart(64, '0'); const addr = (w) => `0x${w.slice(24)}`; const PAGE = 900; const PAGES = 5; // blocks of 0.2 s: a page is the 180 s a position lives, five are a quarter of an hour; some providers read at most 1,000 at once

async function baseRpc(calls, { rpc, send = fetch }) {
  return Promise.all(calls.map(async ([method, ...params]) => {
    const r = await send(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20_000) });
    const j = await r.json(); return j.error || j.result === undefined ? fail('base_unread') : j.result;
  }));
}

/**
 * Whether a wallet can fill its order from Base: `ready`, `no_money`, `no_approval`, or `unknown` when too few providers agree. An order from Base is
 * only a signature, so without the approval it never runs. `approve` is the call that gives it, for exactly this amount; you send it yourself.
 * `sent`: how many transactions of the wallet are mined, as `quorum` providers have seen at least. Yours with number n is in once `sent` is above n.
 */
export async function wallet({ owner, units }, { rpcs = SIDES.base.rpcs, quorum = SIDES.base.quorum, send } = {}) {
  const token = SIDES.base.token.address; const call = (data) => ['eth_call', { to: token, data }, 'latest']; const approve = { to: token, data: `${SIG.approve}${word(BASE_ORDERS)}${word(units)}` };
  const said = (await Promise.allSettled(rpcs.map((rpc) => baseRpc([call(`${SIG.balance}${word(owner)}`), call(`${SIG.allowance}${word(owner)}${word(BASE_ORDERS)}`), ['eth_getTransactionCount', owner, 'latest']], { rpc, send })))).filter((r) => r.status === 'fulfilled')
    .map(({ value: [holds, approved, sent] }) => ({ sent: Number(sent), state: BigInt(holds) < units ? 'no_money' : BigInt(approved) < units ? 'no_approval' : 'ready', holds: BigInt(holds), approved: BigInt(approved) }));
  const same = said.filter((r) => said.filter((o) => o.state === r.state && o.holds === r.holds && o.approved === r.approved).length >= quorum);
  return same.length ? { ...same[0], sent: said.map((r) => r.sent).sort((a, b) => b - a)[quorum - 1], ...(same[0].state === 'no_approval' ? { approve } : {}), providers: same.length } : { state: 'unknown' };
}

/** the time of Base's newest block (unix seconds) as `quorum` providers have reached it at least, or null: a position on Base opens and ends by this clock */
export async function baseTime({ rpcs = SIDES.base.rpcs, quorum = SIDES.base.quorum, send } = {}) {
  const said = (await Promise.allSettled(rpcs.map((rpc) => baseRpc([['eth_getBlockByNumber', 'latest', false]], { rpc, send })))).map((r) => Number(r.value?.[0]?.timestamp)).filter((t) => t > 0);
  return said.sort((a, b) => b - a)[quorum - 1] ?? null;
}

/** the terms of a position on Base as its transaction carries them: the eight words from the order's hash on, then the fees (pure) */
/**
 * Whether a position can still pay its recipient: whoever opens it sets its times (seconds after opening), so one with the whole amount in it can be
 * closed to every payout until it is cancelled. The service's own are 1, 120 and 180.
 */
export const paysInTime = (first, others, back) => first <= 10 && first <= others && others <= 120 && back - others >= 60;
export function termsOf(input, hash, time) {
  const at = input.indexOf(hash) - 64; if (at < 10) return null;
  const w = input.slice(at).match(/.{64}/g) ?? []; if (w.length < 14 || BigInt(`0x${w[8]}`) !== 288n || BigInt(`0x${w[9]}`) !== 128n) return null;
  const n = (i) => BigInt(`0x${w[i]}`); const span = (stage) => Number((n(7) >> BigInt(stage * 32)) & 0xffffffffn);
  const locks = (n(7) & ((1n << 224n) - 1n)) | (BigInt(time) << 224n);
  return { recipient: addr(w[2]), resolver: addr(w[3]), token: addr(w[4]), funds: n(5), arrives: n(5) - n(10) - n(11), app_fee: n(11) > 0n ? { units: n(11), address: addr(w[13]) } : null, opens_at: time + span(4), others_at: time + span(5), ends_at: time + span(6),
    data: `${SIG.address}${word(32)}${w.slice(0, 7).join('')}${word(locks)}${w.slice(8, 14).join('')}` };
}

/** every position opened under the hash, with the transaction that closed it if one did; one provider's word, so only a hint where to look */
async function positionsOf(hash, block, io) {
  const [tip] = block ? [block] : await baseRpc([['eth_blockNumber']], io); const head = Number(tip); const hexOf = (n) => `0x${Math.max(0, n).toString(16)}`;
  const pages = await baseRpc(Array.from({ length: PAGES }, (_, i) => ['eth_getLogs', { address: BASE_CONTRACT, topics: [SIG.created], fromBlock: hexOf(head - (i + 1) * PAGE + 1), toBlock: hexOf(head - i * PAGE) }]), io);
  return Promise.all(pages.flat().filter((l) => l.data.slice(66, 130) === hash).map(async (l) => {
    const position = addr(l.data.slice(2, 66));
    const [after] = await baseRpc([['eth_getLogs', { address: position, fromBlock: l.blockNumber, toBlock: hexOf(block ? Number(l.blockNumber) + PAGE : Math.min(head, Number(l.blockNumber) + PAGE)) }]], io);
    return { position, opened: l.transactionHash, closed: after.find((x) => [SIG.paid, SIG.cancelled].includes(x.topics[0]))?.transactionHash ?? null };
  }));
}

/** one position as one provider reads it by hash: its terms, that the contract derives this very address from them, and what it holds */
/** of several positions under one hash the one that counts: a side may open a second after the first ended, and only one of them pays */
const RANK = ['paid', 'funded', 'empty', 'ended']; const bestOf = (all) => [...all].sort((a, b) => RANK.indexOf(a.state) - RANK.indexOf(b.state))[0] ?? null;
async function readPosition({ position, opened, closed }, { hash, recipient, arrives, now }, io) {
  const [tx, receipt, end] = await baseRpc([['eth_getTransactionByHash', opened], ['eth_getTransactionReceipt', opened], ...(closed ? [['eth_getTransactionReceipt', closed]] : [])], io);
  if (receipt?.status !== '0x1' || !receipt.logs.some((l) => l.address.toLowerCase() === BASE_CONTRACT && l.topics[0] === SIG.created && addr(l.data.slice(2, 66)) === position && l.data.slice(66, 130) === hash)) return { state: 'foreign' };
  const [block, safe] = await baseRpc([['eth_getBlockByNumber', receipt.blockNumber, false], ['eth_getBlockByNumber', 'safe', false]], io);
  const t = termsOf(tx.input.slice(2), hash, Number(block.timestamp));
  // the hash is public once the order is, so anyone can open a position under it: one with other terms is somebody else's
  if (!t || t.token !== SIDES.base.token.address || t.recipient !== recipient.toLowerCase() || t.arrives < BigInt(arrives) || !paysInTime(...[t.opens_at, t.others_at, t.ends_at].map((x) => x - Number(block.timestamp)))) return { state: 'foreign' };
  const [derived, held] = await baseRpc([['eth_call', { to: BASE_CONTRACT, data: t.data }, 'latest'], ['eth_call', { to: t.token, data: `${SIG.balance}${word(position)}` }, 'latest']], io);
  if (addr(derived.slice(2)) !== position) return { state: 'foreign' };
  const { data, ...terms } = t; const done = (sig) => end?.status === '0x1' && end.logs.some((l) => l.address.toLowerCase() === position && l.topics[0] === sig);
  const state = done(SIG.paid) ? 'paid' : done(SIG.cancelled) || t.ends_at <= now ? 'ended' : BigInt(held) >= t.funds ? 'funded' : 'empty';
  return { state, position, transaction: opened, posted: Number(safe.number) >= Number(receipt.blockNumber), ...terms, terms: data.slice(10) };
}

/**
 * Whether the side on Base is funded for the hash of your secret. Any provider may say where a position is; `quorum` of them have to read the
 * same one in the same state. Release the secret only on `funded`, and only with time left before `ends_at`: every other answer, `unknown`
 * included, is no reason to release it. `paid` and `ended` are over; `absent`: no position of yours in the last quarter of an hour.
 * `posted`: `quorum` of them also see its block posted to Ethereum; before that Base's own operator could still drop it. The position pays you
 * only when the side that funded it, or in its last minute a holder of the contract's access token, takes that step: you cannot do it yourself.
 * `terms` of a position on Base are what `payoutCall` needs for that step.
 * `since`, a time shortly before the order was made, finds its position however long ago that was; it has to open and end within 880 s of it.
 */
export async function funded(want, io = {}) { return accountOf('ton', want.recipient) ? fundedOnTon({ ...want, recipient: accountOf('ton', want.recipient) }, io) : fundedOnBase(want, io); }
async function fundedOnBase({ hash, recipient, arrives = 0n, block, since, now = Date.now() / 1000 }, { rpcs = SIDES.base.rpcs, quorum = SIDES.base.quorum, send } = {}) {
  const found = (await Promise.allSettled(rpcs.map(async (rpc) => positionsOf(hash, block ?? (isPast(since, now) ? (await reachOf(since, { rpc, send })).head : undefined), { rpc, send })))).filter((r) => r.status === 'fulfilled').map((r) => r.value);
  if (!found.length) return { state: 'unknown' };
  const at = new Map(); for (const c of found.flat()) at.set(c.position, { ...c, closed: c.closed ?? at.get(c.position)?.closed ?? null });
  let unsure = false; const read = [];
  for (const c of at.values()) {
    const said = (await Promise.allSettled(rpcs.map((rpc) => readPosition(c, { hash, recipient, arrives, now }, { rpc, send })))).filter((r) => r.status === 'fulfilled').map((r) => r.value);
    const same = said.filter((r) => r.state !== 'foreign' && said.filter((o) => o.state === r.state && o.ends_at === r.ends_at).length >= quorum);
    if (same.length) { read.push({ ...same[0], posted: same.filter((r) => r.posted).length >= quorum, providers: same.length }); continue; }
    if (said.filter((r) => r.state === 'foreign').length < quorum) unsure = true;
  }
  const best = bestOf(read); if (best && (!unsure || ['paid', 'funded'].includes(best.state))) return best; // one that could not be read may be the one that pays
  return { state: unsure ? 'unknown' : 'absent' };
}

const PAY_OUT = topic(`publicWithdraw(bytes32,${TERMS})`).slice(0, 10);
/**
 * The call that pays out a funded position on Base when the side that funded it does not: { to, data, from_time, ends_at }. The position takes it from
 * `from_time` until `ends_at` (unix seconds of the chain, its last minute), only from a holder of BASE_ACCESS, and pays its recipient, never the caller.
 * It carries your secret for everybody to read, also when it comes too late and pays nobody: send it only once the secret is out, and only in that minute.
 */
export function payoutCall({ position, terms, others_at, ends_at }, secret) {
  if (!/^[0-9a-f]{64}$/.test(secret) || !/^([0-9a-f]{64}){15}$/.test(terms) || Buffer.from(keccak_256(Buffer.from(secret, 'hex'))).toString('hex') !== terms.slice(128, 192)) fail('wrong_secret');
  return { to: position, data: `${PAY_OUT}${secret}${word(64)}${terms.slice(64)}`, from_time: others_at, ends_at };
}

/** the event of the contract on Base when a side takes an order from Base and its USDC is locked */
const LOCKED = '0x1140dcf80f027f65ebd1c2e98c33e3ebf7ef025d944a079256037cd55271bf98'; const TRANSFER = topic('Transfer(address,address,uint256)');
/** the USDC a receipt moved, as [from, to, amount] */
const moved = (receipt) => receipt.logs.filter((l) => l.address.toLowerCase() === SIDES.base.token.address && l.topics[0] === TRANSFER).map((l) => [addr(l.topics[1].slice(2)), addr(l.topics[2].slice(2)), BigInt(l.data)]);
/** the words of that event: the order's own hash is word 2, then the secret's hash, the owner, the taker, the token and the amount */
const isLock = (l, { hash, owner, units }) => { const at = (i) => l.data.slice(2 + 64 * i, 66 + 64 * i); return l.address.toLowerCase() === BASE_CONTRACT && l.topics[0] === LOCKED && at(3) === hash && addr(at(4)) === owner && addr(at(6)) === SIDES.base.token.address && BigInt(`0x${at(7)}`) === units; };
/** a search from `since` ends 880 s after it, or at the newest block: with 0.2 s a block its pages then reach back past `since`, which the oldest one's time has to show */
const REACH_S = 880; const NEAR_S = 10; const BLOCKS_A_SECOND = 5;
/** whether a search of the newest steps may no longer reach back to `since` */
const isPast = (since, now) => since !== undefined && now > since + REACH_S;
async function reachOf(since, io) {
  const at = async (tag) => { const [b] = await baseRpc([['eth_getBlockByNumber', tag, false]], io); return b ? { number: Number(b.number), time: Number(b.timestamp) } : fail('base_unread'); }; const hexOf = (n) => `0x${Math.max(0, n).toString(16)}`;
  const tip = await at('latest'); const end = since + REACH_S; let head = tip;
  for (let i = 0; head.time > end + NEAR_S || (head !== tip && head.time < end - NEAR_S); i += 1) { if (i === 6) fail('base_unread'); head = await at(hexOf(Math.min(tip.number, head.number - Math.round((head.time - end) * BLOCKS_A_SECOND)))); }
  const oldest = await at(hexOf(head.number - PAGES * PAGE + 1)); return oldest.time <= since ? { tip: tip.number, head: head.number, read_to: head.time } : fail('base_unread');
}
/** where one provider finds the lock of an order and its end: only transactions to read, no proof yet */
async function findLock(want, io) {
  if (want.transaction) { // the lock is known: only its end is looked for
    const [[tip], [receipt]] = await Promise.all([baseRpc([['eth_blockNumber']], io), baseRpc([['eth_getTransactionReceipt', want.transaction]], io)]);
    if (receipt?.status !== '0x1' || !receipt.logs.some((l) => isLock(l, want))) return { opened: null, closed: null };
    return { opened: want.transaction, closed: await endOf(positionIn(receipt, want), want.units, Number(receipt.blockNumber), Number(tip), io) };
  }
  const reach = want.since === undefined ? null : await reachOf(want.since, io); const read_to = reach?.read_to;
  const [tip] = reach ? [reach.head] : want.block ? [want.block] : await baseRpc([['eth_blockNumber']], io); const head = Number(tip); const hexOf = (n) => `0x${Math.max(0, n).toString(16)}`;
  const pages = await baseRpc(Array.from({ length: PAGES }, (_, i) => ['eth_getLogs', { address: BASE_CONTRACT, topics: [LOCKED], fromBlock: hexOf(head - (i + 1) * PAGE + 1), toBlock: hexOf(head - i * PAGE) }]), io);
  const l = pages.flat().find((x) => isLock(x, want)); if (!l) return { opened: null, closed: null, read_to };
  const [receipt] = await baseRpc([['eth_getTransactionReceipt', l.transactionHash]], io); return { opened: l.transactionHash, closed: await endOf(positionIn(receipt, want), want.units, Number(l.blockNumber), reach?.tip ?? head, io) };
}
/** the transaction that ended a position, or null while it has none. Most end within minutes, but whoever funded one may take it back at any later time: one that still holds its USDC has no end, and for an empty one five hours are searched */
const END_PAGES = 100; const PAGES_AT_ONCE = 5;
async function endOf(position, units, from, head, io) {
  for (let i = 0; from + i * PAGE <= head; i += PAGES_AT_ONCE) {
    if (i === END_PAGES) fail('base_unread');
    if (i === PAGES_AT_ONCE) { // reason: a balance that was not read leaves the search as it is
      const [held] = await baseRpc([['eth_call', { to: SIDES.base.token.address, data: `${SIG.balance}${word(position)}` }, 'latest']], io).catch(() => ['0x0']); if (BigInt(held) >= units) return null;
    }
    const ends = await baseRpc(Array.from({ length: PAGES_AT_ONCE }, (_, k) => from + (i + k) * PAGE).filter((at) => at <= head).map((at) => ['eth_getLogs', { address: position, fromBlock: `0x${at.toString(16)}`, toBlock: `0x${Math.min(head, at + PAGE - 1).toString(16)}` }]), io);
    const end = ends.flat().find((x) => [SIG.paid, SIG.cancelled].includes(x.topics[0])); if (end) return end.transactionHash;
  }
  return null;
}
const positionIn = (receipt, { owner, units }) => moved(receipt).find(([from, , n]) => from === owner && n === units)?.[1] ?? fail('base_unread');
/** the token whose holders may end an order's position on Base that did not run */
export const BASE_ACCESS = '0xc8e14d571ad7ec87bed9ec1515c8df4842144c67'; const CANCEL = topic(`publicCancel(${TERMS})`).slice(0, 10);
/**
 * The call that ends an order from Base which did not run, from the log that locked its USDC: { to, data, from_time }. The position takes it from
 * `from_time` on (unix seconds, 300 s after its opening), only from a holder of BASE_ACCESS, and pays the whole amount to the order's owner, never to
 * the caller. It carries every term of the position, and the position refuses terms that are not its own. Null when the log is not as expected.
 */
export function returnCall(log, position) {
  const w = String(log.data).slice(2).match(/.{64}/g) ?? []; const at = (i) => { const n = w[i] === undefined ? NaN : Number(BigInt(`0x${w[i]}`)); return n % 32 === 0 && n / 32 < w.length ? n / 32 : NaN; };
  const o = at(0); const fees = o + at(o + 8); const size = w[fees] === undefined ? NaN : Number(BigInt(`0x${w[fees]}`)); const tail = w.slice(fees + 1, fees + 1 + Math.ceil(size / 32)); if (!(size <= 1024) || tail.length !== Math.ceil(size / 32)) return null;
  const times = BigInt(`0x${w[o + 7]}`); const opened = Number(times >> 224n); const after = Number((times >> 96n) & 0xffffffffn); if (!opened || !after) return null;
  return { to: position, data: `${CANCEL}${word(32)}${w.slice(o, o + 8).join('')}${word(288)}${word(size)}${tail.join('')}`, from_time: opened + after };
}
/** what one provider's own receipts say about that lock */
async function readLock({ opened, closed }, want, io) {
  const [first, last] = await baseRpc([opened, ...(closed ? [closed] : [])].map((h) => ['eth_getTransactionReceipt', h]), io);
  if (first?.status !== '0x1' || !first.logs.some((l) => isLock(l, want))) return { state: 'foreign' };
  const position = positionIn(first, want); const base = { position, transaction: opened }; const over = last?.status === '0x1' && last.logs.some((l) => l.address.toLowerCase() === position && [SIG.paid, SIG.cancelled].includes(l.topics[0]));
  if (!over) { const cancel = returnCall(first.logs.find((l) => isLock(l, want)), position); return { state: 'locked', ...base, ...(cancel ? { cancel } : {}) }; }
  return { state: moved(last).some(([from, to, n]) => from === position && to === want.owner && n === want.units) ? 'returned' : 'ended', ...base, ended_by: closed };
}
/**
 * Where the USDC of an order from Base is: `absent` (no side took the order in the last quarter of an hour, so the USDC never left its wallet for
 * it), `locked` (with `cancel`, the call that returns it once its time is over), `returned` (the whole amount is back with its owner), `ended` (it was paid on), or `unknown`. Any provider may find the lock;
 * `quorum` of them have to read the same from its receipts, or, for `absent`, to find nothing. With the `transaction` that locked it, it is read at
 * any later time; one that is not this order's lock is `unknown`. With `since`, the time in unix seconds the order was made, the search covers the
 * quarter of an hour from then on, however long ago it was, and `absent` says up to which time of Base's own clock (`read_to`) nothing took the order:
 * it can still be taken until it expires, so only a `read_to` after that is the end of it.
 */
export async function lockOnBase({ hash, owner, units, block, transaction, since }, { rpcs = SIDES.base.rpcs, quorum = SIDES.base.quorum, send } = {}) {
  const want = { hash, owner, units: BigInt(units), block, transaction, since }; const answers = async (f) => (await Promise.allSettled(rpcs.map((rpc) => f({ rpc, send })))).filter((r) => r.status === 'fulfilled').map((r) => r.value);
  const found = await answers((io) => findLock(want, io)); const opened = found.find((f) => f.opened)?.opened; 
  if (!opened) return transaction || found.length < quorum ? { state: 'unknown' } : { state: 'absent', ...(since === undefined ? {} : { read_to: found.map((x) => x.read_to).sort((a, b) => b - a)[quorum - 1] }) };
  const closed = found.find((f) => f.opened === opened && f.closed)?.closed ?? null; const said = await answers((io) => readLock({ opened, closed }, want, io));
  const same = said.filter((r) => r.state !== 'foreign' && said.filter((o) => o.state === r.state && o.position === r.position && o.cancel?.data === r.cancel?.data).length >= quorum); return same.length ? { ...same[0], providers: same.length } : { state: 'unknown' };
}

// ── the side on TON, read by two indexes ──
/** the USDT wallet of Omniston's contract on TON: a lock of any other token comes from another wallet */
const TON_USDT_WALLET = '0:4d8c50cd4eabdb281c584edb5464dd8af5bc2c10e2ae01dadf787339c5368a4c';
/** the code a position on TON pays out by, as its cell's hash: a position with other code could pay somebody else */
const POSITION_CODE = 'd30423575384773abaad8d3c6f763898afa3d57a5693005904b7c61e95cee630';
/** two independent indexes of TON, each with its own words for the same transaction; `body` is read only where it is needed */
export const TON_INDEXES = [
  { holds: [(a) => `https://toncenter.com/api/v3/jetton/wallets?limit=1&owner_address=${encodeURIComponent(a)}&jetton_address=${encodeURIComponent(SIDES.ton.token.address)}`, (j) => BigInt(j.jetton_wallets[0]?.balance ?? 0)],
    gram: [(a) => `https://toncenter.com/api/v3/accountStates?include_boc=false&address=${encodeURIComponent(a)}`, (j) => BigInt(j.accounts[0]?.balance ?? 0)],
    head: ['https://toncenter.com/api/v3/masterchainInfo', (j) => j.last.gen_utime], message: (h) => `https://toncenter.com/api/v3/transactionsByMessage?direction=in&limit=1&msg_hash=${h}`, sent: (j) => (j.transactions[0] ? Buffer.from(j.transactions[0].hash, 'base64').toString('hex') : null),
    older: (a, n, lt) => `https://toncenter.com/api/v3/transactions?sort=desc&limit=${n}&end_lt=${BigInt(lt) - 1n}&account=${encodeURIComponent(a)}`,
    url: (a, n, from) => `https://toncenter.com/api/v3/transactions?sort=${from ? `asc&start_lt=${from}` : 'desc'}&limit=${n}&account=${encodeURIComponent(a)}`, take: (j) => j.transactions.filter((x) => x.mc_block_seqno && !x.emulated).map((x) => ({ at: x.now, lt: x.lt, hash: Buffer.from(x.hash, 'base64').toString('hex'), ok: !x.description?.aborted, source: low(x.in_msg?.source), op: x.in_msg?.opcode,
    body: () => Cell.fromBase64(x.in_msg.message_content.body), out: x.out_msgs.map((m) => ({ op: m.opcode, to: low(m.destination), body: () => Cell.fromBase64(m.message_content.body) })) })) },
  { holds: [(a) => `https://tonapi.io/v2/accounts/${encodeURIComponent(a)}/jettons/${encodeURIComponent(SIDES.ton.token.address)}`, (j) => BigInt(j.balance), (status, j) => status === 404 && /has no jetton wallet/.test(j?.error)],
    gram: [(a) => `https://tonapi.io/v2/accounts/${encodeURIComponent(a)}`, (j) => BigInt(j.balance)],
    head: ['https://tonapi.io/v2/blockchain/masterchain-head', (j) => j.gen_utime], message: (h) => `https://tonapi.io/v2/blockchain/messages/${h}/transaction`, sent: (j) => j.hash, none: (status, j) => status === 404 && j?.error === 'transaction not found',
    older: (a, n, lt) => `https://tonapi.io/v2/blockchain/accounts/${encodeURIComponent(a)}/transactions?limit=${n}&before_lt=${lt}`,
    url: (a, n, from) => `https://tonapi.io/v2/blockchain/accounts/${encodeURIComponent(a)}/transactions?limit=${n}${from ? `&sort_order=asc&after_lt=${BigInt(from) - 1n}` : ''}`, take: (j) => j.transactions.map((x) => ({ at: x.utime, lt: x.lt, hash: x.hash, ok: x.success === true && !x.aborted, source: low(x.in_msg?.source?.address), op: x.in_msg?.op_code,
    body: () => Cell.fromBoc(Buffer.from(x.in_msg.raw_body, 'hex'))[0], out: x.out_msgs.map((m) => ({ op: m.op_code, to: low(m.destination?.address), body: () => Cell.fromBoc(Buffer.from(m.raw_body, 'hex'))[0] })) })) },
];
async function told(url, take, { send = fetch, wait = 1_200, tonKeys }, none = () => false) {
  for (let i = 0; i < 6; i++) {
    const r = await send(url, tonAsk(url, tonKeys)); if (r.ok) return take(await r.json()); if (r.status !== 429 && r.status < 500) { if (none(r.status, await r.json())) return null; break; }
    await new Promise((done) => { setTimeout(done, wait); }); // both allow about one read a second
  }
  return fail('ton_unread');
}
const indexed = (index, account, n, io, from) => told(index.url(account, n, from), index.take, io);
/** what a wallet on TON pays beside the attached Gram to send one message, in nanogram: a few thousandths, taken here with room */
const SEND_GRAM = 20_000_000n;
/**
 * Whether a wallet on TON can send its order: `ready`, `no_money` (its USDT), `no_gram` (what the message attaches and the fee), or `unknown` unless
 * both indexes say the same. A wallet short of Gram takes the signed message all the same, reports success and locks nothing.
 */
export async function tonWallet({ owner, units, attach = ATTACH_MOST }, { indexes = TON_INDEXES, ...io } = {}) {
  const need = BigInt(attach) + SEND_GRAM;
  const one = async (i) => { const [holds, gram] = [await told(i.holds[0](owner), i.holds[1], io, i.holds[2]) ?? 0n, await told(i.gram[0](owner), i.gram[1], io)]; return { state: holds < units ? 'no_money' : gram < need ? 'no_gram' : 'ready', holds, gram, need }; };
  const said = await Promise.allSettled(indexes.map(one)); const [a] = said;
  return said.length > 1 && said.every((r) => r.status === 'fulfilled' && r.value.state === a.value?.state && r.value.holds === a.value.holds) ? a.value : { state: 'unknown' };
}
/** whether one of a message's cells names this hash where an order's lock keeps it, behind its first 32 bits (pure) */
const names = (cell, hash) => (cell.bits.length >= 288 && cell.beginParse().skip(32).loadBuffer(32).toString('hex') === hash) || cell.refs.some((c) => names(c, hash));
/** whether the order on TON under the hash of your secret told the service's contract to pay its USDT out, back or on: then no secret moves anything there
 *  any more. True only when both indexes show that the contract at `order` was opened for this hash, and that it is over */
export async function orderOver({ order, hash }, { indexes = TON_INDEXES, ...io } = {}) {
  const said = await Promise.allSettled(indexes.map((i) => indexed(i, order, 100, io)));
  return said.length > 1 && said.every((r) => r.status === 'fulfilled' && r.value.some((x) => x.ok && x.out.some((m) => m.op === OP.pays_out && m.to === TON_CONTRACT))
    && r.value.some((x) => x.ok && x.source === TON_CONTRACT && x.op === OP.opened && names(x.body(), hash)));
}
/** the time of TON's newest block (unix seconds) as the index that is furthest has it, or null when none answers */
export async function tonTime({ indexes = TON_INDEXES, ...io } = {}) {
  const said = (await Promise.allSettled(indexes.map((i) => told(...i.head, io)))).filter((r) => r.status === 'fulfilled').map((r) => Number(r.value)).filter((t) => t > 0);
  return said.length ? Math.max(...said) : null;
}
/** TON has to be this far past a message's end before its absence is final: the indexes write a block down some seconds after it */
const PAST_S = 30; const SENDS = '0x0f8a7ea5';
/**
 * What became of a signed message to a wallet on TON, by its name (its normalized hash, 64 hex digits) and its end: `sent` with its transaction, or
 * `never` once both indexes read TON past that end and neither knows it, for a wallet takes no message after its end. Anything else is `unknown`.
 */
export async function sentOnTon({ message, valid_until }, { indexes = TON_INDEXES, quorum = 2, ...io } = {}) {
  if (!/^[0-9a-f]{64}$/.test(message) || !Number.isSafeInteger(valid_until)) fail('no_message');
  const one = async (i) => { const at = Number(await told(...i.head, io)); return { at, transaction: await told(i.message(message), i.sent, io, i.none) }; };
  const said = (await Promise.allSettled(indexes.map(one))).filter((r) => r.status === 'fulfilled').map((r) => r.value);
  const transaction = said.find((r) => /^[0-9a-f]{64}$/.test(r.transaction ?? ''))?.transaction; if (transaction) return { state: 'sent', transaction };
  return { state: said.filter((r) => r.transaction === null && r.at > valid_until + PAST_S).length >= quorum ? 'never' : 'unknown' };
}
/** how far two clocks may differ here, and how many pages of a busy wallet are read */
const APART_S = 300; const PAGES_MOST = 20;
/**
 * Whether a wallet on TON sent the message of an order built for it, by the very bytes (`payload`) that reached its USDT wallet: `sent` with every such
 * transaction, the oldest first (a wallet may send one twice, and the contract sends the second amount back), or `absent` once both indexes read the whole
 * time from `since` to past `until` and show none. Anything else is `unknown`. `orderOf` then says which of them opened the order.
 */
export async function lockOf({ owner, payload, since, until }, { indexes = TON_INDEXES, ...io } = {}) {
  const account = tonTokenWallet(owner); const want = Cell.fromHex(payload).hash(); const same = (x) => { try { return x.body().hash().equals(want); } catch { return false; } }; // reason: a message without a body is not this one
  const one = async (i) => {
    const at = Number(await told(...i.head, io)); const found = []; let whole = false; let lt = null;
    for (let page = 0; page < PAGES_MOST && !whole; page++) { const rows = await told(lt === null ? i.url(account, 100) : i.older(account, 100, lt), i.take, io); found.push(...rows.filter((x) => x.op === SENDS && x.ok && same(x)).map((x) => x.hash)); whole = rows.length < 100 || rows.at(-1).at < since - APART_S; lt = rows.at(-1)?.lt; }
    return { found, whole: whole && at > until + PAST_S };
  };
  const said = (await Promise.allSettled(indexes.map(one))).filter((r) => r.status === 'fulfilled').map((r) => r.value); const transactions = [...new Set(said.flatMap((r) => r.found.reverse()))];
  return transactions.length ? { state: 'sent', transactions } : { state: said.length > 1 && said.every((r) => r.whole) ? 'absent' : 'unknown' };
}
/** the terms of a position on TON from the message that opened it, or null: whom it pays, how much after the fees, the fee of the app that brought
 *  the order (`app_fee`, or null) and its times (pure) */
export function tonPosition(message) {
  try {
    const m = message.beginParse(); m.skip(96); const funds = m.loadCoins(); const p = message.refs.at(-1); const [terms, code, , fees] = p.refs; const t = terms.beginParse();
    if (p.beginParse().loadUint(32) !== 0xc0a5f0d9 || t.loadUint(32) !== 0x9439f10c || code.hash().toString('hex') !== POSITION_CODE) return null;
    const hash = t.loadBuffer(32).toString('hex'); const recipient = t.loadAddress().toRawString(); const first = t.loadUint(64); const others = t.loadUint(64); const back = t.loadUint(64);
    const f = fees.beginParse(); const app = f.loadMaybeAddress(); const cut = [f.loadUint(32), f.loadUint(32)].map((ppm) => (funds * BigInt(ppm) + 999_999n) / 1_000_000n); if (f.loadUint(32) !== 0) return null;
    return { hash, recipient, funds, arrives: funds - cut[0] - cut[1], app_fee: app && cut[0] > 0n ? { units: cut[0], address: app.toRawString() } : null, first, others, back };
  } catch { return null; } // reason: a lock that is no position has other cells
}
/** the position under `hash` that pays `recipient`, as one index shows it; `foreign` when all under this hash are somebody else's */
async function tonSays(index, { hash, recipient, arrives, now, from }, io) {
  const all = await indexed(index, TON_CONTRACT, 100, io, from); let foreign = false; const read = [];
  for (const x of all) {
    if (!x.ok || x.op !== OP.taken) continue;
    const t = tonPosition(x.body()); if (t?.hash !== hash) continue; const position = x.out.find((m) => m.op === OP.opened)?.to;
    if (!position || x.source !== TON_USDT_WALLET || t.recipient !== recipient || t.arrives < BigInt(arrives) || !paysInTime(t.first, t.others, t.back)) { foreign = true; continue; }
    const base = { position, transaction: x.hash, recipient, funds: t.funds, arrives: t.arrives, app_fee: t.app_fee, public_from: x.at + t.others, ends_at: x.at + t.back };
    const end = all.find((e) => e.ok && e.source === position && e.op === OP.pays_out);
    if (end) { const paid = end.out.some((m) => { if (Number(m.op) !== PAYS) return false; const b = m.body().beginParse(); b.skip(96); return b.loadCoins() >= t.arrives && b.loadAddress().toRawString() === recipient; }); read.push({ state: paid ? 'paid' : 'ended', ...base }); continue; }
    if (base.ends_at <= now) { read.push({ state: 'ended', ...base }); continue; }
    const own = await indexed(index, position, 5, io); read.push({ state: own.some((e) => e.ok && e.source === TON_CONTRACT && e.op === OP.opened) ? 'funded' : 'empty', ...base });
  }
  // the newest hundred steps, half an hour or more, or the first hundred from `from` on: 880 s hold about 55 of them at most
  return bestOf(read) ?? { state: foreign ? 'foreign' : 'absent' };
}
/** the contract's first step from `since` on, as its place in TON's order. One index says it: a wrong place only finds nothing, both still read the position */
const placeOf = async (since, io) => (await tonIndex(`transactions?sort=asc&limit=1&start_utime=${Math.floor(since)}&account=${encodeURIComponent(TON_CONTRACT)}`, io)).transactions[0]?.lt ?? fail('ton_unread');
async function fundedOnTon({ hash, recipient, arrives = 0n, since, now = Date.now() / 1000 }, { indexes = TON_INDEXES, quorum = 2, ...io } = {}) {
  let from; try { from = isPast(since, now) ? await placeOf(since, io) : undefined; } catch { return { state: 'unknown' }; } // reason: without the place no index is asked
  const said = (await Promise.allSettled(indexes.map((i) => tonSays(i, { hash, recipient, arrives, now, from }, io)))).filter((r) => r.status === 'fulfilled').map((r) => (r.value.state === 'foreign' ? { state: 'absent' } : r.value));
  const same = said.filter((r) => said.filter((o) => o.state === r.state && o.position === r.position && o.ends_at === r.ends_at && o.arrives === r.arrives).length >= quorum);
  if (!same.length) return { state: 'unknown' };
  return same[0].state === 'absent' ? { state: 'absent' } : { ...same[0], posted: true, providers: same.length }; // a block both indexes show is in TON's masterchain, which is final
}
