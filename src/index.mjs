// Omniston between TON and Base: the live price, an order built by the service, its bytes checked before anyone signs, and
// where an order stands. Nothing here holds a key, signs or sends. The secret that releases an order is made by `secretOf` on the caller's side;
// the service is given its hash only.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { keccak_256 } from '@noble/hashes/sha3';
import { Address, Cell, beginCell, external, storeMessage } from '@ton/core';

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
  const { owners, ...terms } = orderTerms(root.refs[0]); return { gives, ...terms, owners: [response, ...owners] };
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
const OP = { taken: '0x7362d09c', opened: '0xf240cd30', reserved: '0x2254c346', pays_out: '0x18fd128c' }; const RUNS_FOR = 300;
async function tonIndex(path, { send = fetch, wait = 1_200 } = {}) {
  for (let i = 0; i < 8; i++) {
    const r = await send(`https://toncenter.com/api/v3/${path}`, { signal: AbortSignal.timeout(20_000) }); if (r.ok) return r.json(); if (r.status !== 429) break;
    await new Promise((done) => { setTimeout(done, wait); }); // the public limit is one read a second
  }
  return fail('ton_unread');
}
/**
 * The order a lock on TON opened, from the hash of the lock's transaction: its contract, its terms and where it stands: `open` (nobody took it, or
 * a run failed), `reserved` (the other side is at it) or `ended` (its USDT was paid out). `returns_at`: from then on `returnMessage` pays an open order's USDT back. Null while the
 * chain shows no such order. One index says this, and a wrong word costs nothing: the message can pay the order's owner only.
 */
export async function orderOf(transaction, io) {
  if (!/^[0-9a-f]{64}$/.test(transaction)) fail('no_transaction');
  const t = (await tonIndex(`traces?include_actions=false&tx_hash=${transaction}`, io)).traces?.[0]; const steps = Object.values(t?.transactions ?? {}); const low = (a) => String(a ?? '').toLowerCase();
  const taken = steps.find((x) => low(x.account) === TON_CONTRACT && x.in_msg?.opcode === OP.taken); const first = steps.find((x) => low(x.in_msg?.source) === TON_CONTRACT && x.in_msg.opcode === OP.opened && !x.description?.aborted);
  if (!taken || !first) return null;
  let terms; try { terms = orderTerms(Cell.fromBase64(taken.in_msg.message_content.body).refs.at(-1)); } catch { return null; } // reason: an order within TON has other cells
  const { owners, ...rest } = terms; const order = low(first.account);
  const { transactions } = await tonIndex(`transactions?limit=20&sort=desc&account=${encodeURIComponent(order)}`, io); const ran = transactions.filter((x) => !x.description?.aborted); const last = ran[0] ?? first;
  // an order is over only when it told the service's contract to pay its USDT out; after a run that failed it still holds it
  const over = ran.some((x) => x.out_msgs?.some((m) => m.opcode === OP.pays_out && low(m.destination) === TON_CONTRACT));
  return { order, owner: owners[0], ...rest, opened_at: first.now, returns_at: last.now + RUNS_FOR, state: over ? 'ended' : last.in_msg?.opcode === OP.reserved ? 'reserved' : 'open' };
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

/** where an order stands: the service's own words for it. It is no proof that your side is funded: read that on the chain yourself */
export async function follow(from, quote_id, trader, io) {
  return ask('OrderRpc.Track', { quote_id: quote_id.replace(/^0+/, ''), trader_address: { [from]: trader } }, (m) => m.params?.result?.order ?? null, io);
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
const SIG = { created: topic('DstEscrowCreated(address,bytes32,uint256)'), paid: topic('EscrowWithdrawal(bytes32)'), cancelled: topic('EscrowCancelled()'), address: topic(`addressOfEscrowDst(${TERMS})`).slice(0, 10), balance: topic('balanceOf(address)').slice(0, 10) };
const word = (n) => BigInt(n).toString(16).padStart(64, '0'); const addr = (w) => `0x${w.slice(24)}`; const PAGE = 900; const PAGES = 5; // blocks of 0.2 s: a page is the 180 s a position lives, five are a quarter of an hour; some providers read at most 1,000 at once

async function baseRpc(calls, { rpc, send = fetch }) {
  return Promise.all(calls.map(async ([method, ...params]) => {
    const r = await send(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20_000) });
    const j = await r.json(); return j.error || j.result === undefined ? fail('base_unread') : j.result;
  }));
}

/** the terms of a position on Base as its transaction carries them: the eight words from the order's hash on, then the fees (pure) */
export function termsOf(input, hash, time) {
  const at = input.indexOf(hash) - 64; if (at < 10) return null;
  const w = input.slice(at).match(/.{64}/g) ?? []; if (w.length < 14 || BigInt(`0x${w[8]}`) !== 288n || BigInt(`0x${w[9]}`) !== 128n) return null;
  const n = (i) => BigInt(`0x${w[i]}`); const span = (stage) => Number((n(7) >> BigInt(stage * 32)) & 0xffffffffn);
  const locks = (n(7) & ((1n << 224n) - 1n)) | (BigInt(time) << 224n);
  return { recipient: addr(w[2]), resolver: addr(w[3]), token: addr(w[4]), funds: n(5), arrives: n(5) - n(10) - n(11), opens_at: time + span(4), others_at: time + span(5), ends_at: time + span(6),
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
async function readPosition({ position, opened, closed }, { hash, recipient, arrives, now }, io) {
  const [tx, receipt, end] = await baseRpc([['eth_getTransactionByHash', opened], ['eth_getTransactionReceipt', opened], ...(closed ? [['eth_getTransactionReceipt', closed]] : [])], io);
  if (receipt?.status !== '0x1' || !receipt.logs.some((l) => l.address.toLowerCase() === BASE_CONTRACT && l.topics[0] === SIG.created && addr(l.data.slice(2, 66)) === position && l.data.slice(66, 130) === hash)) return { state: 'foreign' };
  const [block, safe] = await baseRpc([['eth_getBlockByNumber', receipt.blockNumber, false], ['eth_getBlockByNumber', 'safe', false]], io);
  const t = termsOf(tx.input.slice(2), hash, Number(block.timestamp));
  // the hash is public once the order is, so anyone can open a position under it: one with other terms is somebody else's
  if (!t || t.token !== SIDES.base.token.address || t.recipient !== recipient.toLowerCase() || t.arrives < BigInt(arrives)) return { state: 'foreign' };
  const [derived, held] = await baseRpc([['eth_call', { to: BASE_CONTRACT, data: t.data }, 'latest'], ['eth_call', { to: t.token, data: `${SIG.balance}${word(position)}` }, 'latest']], io);
  if (addr(derived.slice(2)) !== position) return { state: 'foreign' };
  const { data: _data, ...terms } = t; const done = (sig) => end?.status === '0x1' && end.logs.some((l) => l.address.toLowerCase() === position && l.topics[0] === sig);
  const state = done(SIG.paid) ? 'paid' : done(SIG.cancelled) || t.ends_at <= now ? 'ended' : BigInt(held) >= t.funds ? 'funded' : 'empty';
  return { state, position, transaction: opened, posted: Number(safe.number) >= Number(receipt.blockNumber), ...terms };
}

/**
 * Whether the side on Base is funded for the hash of your secret. Any provider may say where a position is; `quorum` of them have to read the
 * same one in the same state. Release the secret only on `funded`, and only with time left before `ends_at`: every other answer, `unknown`
 * included, is no reason to release it. `paid` and `ended` are over; `absent`: no position of yours in the last quarter of an hour.
 * `posted`: `quorum` of them also see its block posted to Ethereum; before that Base's own operator could still drop it. The position pays you
 * only when the side that funded it, or in its last minute a holder of the contract's access token, takes that step: you cannot do it yourself.
 */
export async function funded({ hash, recipient, arrives = 0n, block, now = Date.now() / 1000 }, { rpcs = SIDES.base.rpcs, quorum = SIDES.base.quorum, send } = {}) {
  const found = (await Promise.allSettled(rpcs.map((rpc) => positionsOf(hash, block, { rpc, send })))).filter((r) => r.status === 'fulfilled').map((r) => r.value);
  if (!found.length) return { state: 'unknown' };
  const at = new Map(); for (const c of found.flat()) at.set(c.position, { ...c, closed: c.closed ?? at.get(c.position)?.closed ?? null });
  let unsure = false;
  for (const c of at.values()) {
    const said = (await Promise.allSettled(rpcs.map((rpc) => readPosition(c, { hash, recipient, arrives, now }, { rpc, send })))).filter((r) => r.status === 'fulfilled').map((r) => r.value);
    const same = said.filter((r) => r.state !== 'foreign' && said.filter((o) => o.state === r.state && o.ends_at === r.ends_at).length >= quorum);
    if (same.length) return { ...same[0], posted: same.filter((r) => r.posted).length >= quorum, providers: same.length };
    if (said.filter((r) => r.state === 'foreign').length < quorum) unsure = true;
  }
  return { state: unsure ? 'unknown' : 'absent' };
}
