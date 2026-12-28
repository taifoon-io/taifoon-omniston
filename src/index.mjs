// Omniston between TON and Base: the live price, an order built by the service, its bytes checked before anyone signs, and
// where an order stands. Nothing here holds a key, signs or sends. The secret that releases an order is made by `secretOf` on the caller's side;
// the service is given its hash only.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { keccak_256 } from '@noble/hashes/sha3';
import { Address, Cell } from '@ton/core';

/** the two networks and their dollar tokens, vendored from the coord language (scripts/vendor.mjs) */
export const { sides: SIDES } = JSON.parse(readFileSync(new URL('../coord-lang/omniston.json', import.meta.url), 'utf8'));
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
      if (m.error) return end(no, new Error(m.error.message ?? 'refused'));
      const got = take(m); if (got === 'no_quote') why = 'no_quote'; else if (got && better(got, best)) best = got;
      if (best && !settleMs) return finish();
      if (best) settle ??= setTimeout(finish, settleMs);
      return undefined;
    };
  });
}

/** the best live price of moving `units` from a side to the other */
export async function quote(from, units, io) {
  const q = await ask('QuoteRpc.Quote', { input_asset: asset(from), output_asset: asset(other(from)), input_units: String(units), settlement_params: [{ order: {} }] },
    (m) => { const r = m.params?.result; return r?.quote_updated ?? (r?.no_quote ? 'no_quote' : null); }, { settleMs: 1_000, better: (a, b) => !b || BigInt(a.output_units) >= BigInt(b.output_units), ...io });
  return quoteOf(from, q);
}
/** the service's quote as this package reads it (pure) */
export function quoteOf(from, q) {
  const fee = BigInt(q.protocol_fee_units ?? 0); const gives = BigInt(q.input_units); const arrives = BigInt(q.output_units);
  need(q.order?.htlc_hashing_function === KECCAK, 'unknown_hash_function');
  return { quote_id: q.quote_id.padStart(64, '0'), sent_id: q.quote_id, from, to: other(from), gives, arrives, funds: arrives + fee, fee, cost: gives - arrives, seconds: Number(q.estimated_settlement_duration ?? 0),
    ton_gas: from === 'ton' ? BigInt(q.estimated_gas_consumption ?? 0) : 0n, start_by: Number(q.order.trade_start_deadline ?? 0) };
}

/** a fresh secret and the hash that locks an order to it. Keep the secret until your own read shows your side funded; then it releases both */
export const secretOf = (secret = randomBytes(32)) => ({ secret: Buffer.from(secret).toString('hex'), hash: Buffer.from(keccak_256(secret)).toString('hex') });

/** the order the service builds for a quote: { owner, recipient, hash } → what the owner would sign, unsigned */
export async function build(q, { owner, recipient, hash }, io) {
  const p = { quote_id: q.sent_id, owner_src_address: { [q.from]: owner }, trader_dst_address: { [q.to]: recipient }, htlc_secrets: { provided: { hashes: [Buffer.from(hash, 'hex').toString('base64')] } } };
  return ask(q.from === 'ton' ? 'TonRpc.BuildEscrowTransfer' : 'EvmRpc.BuildOrderPayload', p, (m) => (m.id === 1 ? m.result : null), io);
}

/** what an order's bytes say, against what was asked: [{ check, ok }]. Read from the bytes alone, never from the service's description (pure) */
export function checkOrder(q, { owner, recipient, hash }, built) {
  const out = []; const say = (check, ok) => out.push({ check, ok: ok === true });
  const read = (f) => { try { return f(); } catch { return null; } }; // reason: bytes of another shape hold nothing to check, so every check of them fails
  if (q.from === 'ton') {
    const o = built.messages?.length === 1 ? read(() => tonOrder(built.messages[0].payload)) : null;
    say('one_message', built.messages?.length === 1);
    say('gives', o?.gives === q.gives); say('funds', o?.funds === q.funds); say('token', o?.token === SIDES.base.token.address && o?.chain === 8453n);
    say('recipient', o?.recipient === recipient); say('hash', o?.hash === hash); say('returns_to_owner', Boolean(o) && o.owners.every((a) => a === owner)); say('quote', o?.quote_id === q.quote_id);
    return out;
  }
  const t = read(() => JSON.parse(built.typed_data)); const m = t?.message ?? {}; const ext = Buffer.from(built.order_extension ?? '', 'base64'); const low = (v) => String(v ?? '').toLowerCase();
  say('network', Number(t?.domain?.chainId) === Number(SIDES.base.network.split(':')[1])); say('owner', low(m.maker) === owner); say('token', low(m.makerAsset) === SIDES.base.token.address);
  say('gives', String(m.makingAmount) === String(q.gives)); say('funds', String(m.takingAmount) === String(q.funds));
  // the order's salt carries the hash of the extension, so a signature on the order also fixes the recipient and the secret's hash
  say('signature_covers_extension', ext.length > 0 && read(() => (BigInt(m.salt) & ((1n << 160n) - 1n)) === BigInt(`0x${Buffer.from(keccak_256(ext)).subarray(12).toString('hex')}`)));
  say('recipient', ext.includes(Buffer.from(recipient.slice(2), 'hex'))); say('hash', ext.includes(Buffer.from(hash, 'hex')));
  return out;
}

/** the fields of a TON order, by their place in its cells */
export function tonOrder(payload) {
  const root = Cell.fromHex(payload); const s = root.beginParse(); need(s.loadUint(32) === 0x0f8a7ea5, 'not_a_transfer'); s.skip(64);
  const gives = s.loadCoins(); s.loadAddress(); const response = s.loadAddress().toRawString();
  const order = root.refs[0]; const [terms, , back] = order.refs; const [source, target] = terms.refs; const lock = source.refs[1];
  const at = (cell, i) => { const b = cell.beginParse(); b.skip(i); return b; }; const own = (cell, i) => `0:${at(cell, i).loadBuffer(32).toString('hex')}`;
  const d = target.beginParse();
  return { gives, quote_id: at(order, 32).loadBuffer(32).toString('hex'), hash: at(lock, 32).loadBuffer(32).toString('hex'), owners: [response, own(order, 300), own(lock.refs[0], 11), own(back, 278)],
    chain: d.loadUintBig(64), token: `0x${d.loadBuffer(20).toString('hex')}`, recipient: `0x${d.loadBuffer(20).toString('hex')}`, funds: d.loadCoins() };
}

/** where an order stands: the service's own words for it. It is no proof that your side is funded: read that on the chain yourself */
export async function follow(from, quote_id, trader, io) {
  return ask('OrderRpc.Track', { quote_id: quote_id.replace(/^0+/, ''), trader_address: { [from]: trader } }, (m) => m.params?.result?.order ?? null, io);
}

/** a public read of the Taifoon API */
export async function coord(path) {
  const r = await fetch(`${COORD()}${path}`, { signal: AbortSignal.timeout(30_000) }); const j = await r.json().catch(() => null); // reason: an answer that is no JSON is named by its status
  return j ?? fail(`http_${r.status}`);
}
