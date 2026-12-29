/**
 * One whole exchange from the side of the wallet: it makes the secret, checks the order's bytes, has the wallet sign, and gives the secret out only once
 * its own read of the chain shows the money locked for you. The service in between is asked, never believed: what it says decides no signature, no secret and
 * no end. After the secret is out, though, you rely on the side that locked the money to pay it to you (`relies_on`).
 *
 * One program at a time per state.
 *
 *   await exchange({ from: 'ton', units, least, owner, recipient, call, sign, keep })   → { state, … }
 *     call(name, body)   one question to an exchange service (plan, start, next, release), its answer as an object
 *     sign(order)        your wallet: { messages, valid_until } → { transaction } if it knows it (any other answer will do: the payment is found by its bytes), or
 *                        from Base { typed, approve? } → { signature }. `rawTransaction(order, owner)` is the order as TON's Agentic Wallet tools take it
 *     keep(state)        writes the state down before anything can go wrong; it holds your secret. `keepIn(path)` makes one for a file
 *     tell(news)         what happens: { step, reason?, message? }; with `return` comes the message that brings your USDT back, which anybody may send to TON
 *     state              the state of an exchange that was interrupted: it goes on from there and never signs twice
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { BASE_ORDERS, SIDES, accountOf, baseTime, checkOrder, funded, lockOf, lockOnBase, orderOf, orderOver, other, returnMessage, secretOf, tonTime } from './index.mjs';

/** the money for you has to stay locked at least this long when the secret goes out, by the side you receive on */
const LEFT_S = Object.freeze({ ton: 120, base: 60 });
/** how far past an order's end a wallet's lock is searched, and how far before its beginning */
const PAST_S = 60; const APART_S = 120; const LIFE_S = 315;
/** this long after an order's end the other side has paid, or the money for you is gone */ const PAID_S = 300;
/** a look at the chains is waited for this long; a slower one goes on beside the exchange, so it never holds the secret up */ const SOON_MS = 1_000;
/** when an order began at the earliest, from its own end: our clock may be wrong, the order's bytes are not */
const beganOf = (s) => s.plan.start_by - LIFE_S - APART_S;
/** a word of the service that may be passed on: it could send back what it was given */
const wordOf = (v) => (/^[a-z_]{3,40}$/.test(v ?? '') ? v : undefined); const ENDS = new Set(['done', 'returned']);
/** an exchange nobody speaks of is looked at this often */ const LOOK_S = 30; /** and a payment nobody named is searched this often */ const SEARCH_S = 10;
/** what you rely on somebody else for, by the side your money leaves */
const RELIES = Object.freeze({ ton: ['payout_after_secret'], base: ['payout_after_secret', 'return_of_taken_usdc'] });
const word = (v) => BigInt(v).toString(16).padStart(64, '0'); const now = () => Math.floor(Date.now() / 1000);
const approval = (units) => ({ to: SIDES.base.token.address, data: `0x095ea7b3${word(BASE_ORDERS)}${word(units)}` });

/**
 * What a service's plan says against what you asked: [{ check, ok }]. The order is read from its bytes (`checkOrder`), so a plan with other terms, another
 * recipient or a higher fee than `most_pips` fails, whoever made it (pure).
 */
export function checkPlan({ from, units, least, owner, recipient, hash, most_pips = 10_000 }, { plan = {}, sign = {} } = {}, { now: at = now() } = {}) {
  const out = []; const say = (check, ok) => out.push({ check, ok: ok === true }); let q; let built;
  try {
    const n = (k) => BigInt(plan[k]); q = { from, quote_id: String(plan.quote_id), gives: n('gives'), arrives: n('arrives'), fee: n('fee'), funds: n('arrives') + n('fee'), yours: n('yours'), yours_pips: Number(plan.yours_pips), start_by: Number(plan.start_by) };
    built = from === 'ton' ? { messages: sign.messages.map((m) => ({ target_address: m.to, send_amount: m.attach, payload: m.payload })) } : { typed_data: JSON.stringify(sign.typed), order_extension: Buffer.from(sign.extension, 'hex').toString('base64') };
  } catch { return [{ check: 'readable', ok: false }]; } // reason: a plan of another shape has nothing to check, and nothing of it is signed
  say('amount', q.gives === units); say('least', q.arrives >= least); say('service_fee', q.yours_pips >= 0 && q.yours_pips <= most_pips);
  if (sign.approve) { const a = approval(units); say('approves_this_amount', from === 'base' && String(sign.approve.to).toLowerCase() === a.to && String(sign.approve.data).toLowerCase() === a.data); }
  let order; try { order = checkOrder(q, { owner, recipient, hash }, built, { now: at }); } catch { order = [{ check: 'readable', ok: false }]; } // reason: bytes nobody can read are not signed
  return [...out, ...order];
}

/** a `keep` that writes one file, readable by you alone, whole or not at all */
export function keepIn(path) {
  return (state) => { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); const fd = openSync(`${path}.tmp`, 'w', 0o600); try { writeFileSync(fd, JSON.stringify(state)); fsyncSync(fd); } finally { closeSync(fd); } renameSync(`${path}.tmp`, path); const d = openSync(dirname(path), 'r'); try { fsyncSync(d); } finally { closeSync(d); } };
}
/** the state `keepIn` wrote, or undefined when there is none yet; a file nobody can read is an error, for it may hold the secret of an open exchange */
export const keptIn = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return undefined; throw new Error('state_unreadable'); } };

/** the order as your wallet gets it: only what was checked, whatever else the service sent along */
const orderFor = (from, units, { plan, sign }) => (from === 'ton' ? { messages: sign.messages.map((m) => ({ to: String(m.to), attach: String(m.attach), payload: String(m.payload) })), valid_until: Number(plan.start_by) }
  : { typed: (({ domain, types, primaryType, message }) => ({ domain, types, primaryType, message }))(sign.typed), ...(sign.approve ? { approve: approval(units) } : {}) });
/** an order from TON as `send_raw_transaction` of `@ton/mcp` takes it (pure) */
export const rawTransaction = ({ messages, valid_until }, owner) => ({ fromAddress: owner, validUntil: valid_until, messages: messages.map((m) => ({ address: m.to, amount: m.attach, payload: Buffer.from(m.payload, 'hex').toString('base64') })) });
/** the one thing kept of what a wallet answers */
const signedOf = (from, a) => { const [name, digits] = from === 'ton' ? ['transaction', 64] : ['signature', 130]; const v = String(a?.[name] ?? '').replace(/^0x/, '').toLowerCase(); return new RegExp(`^[0-9a-f]{${digits}}$`).test(v) ? { [name]: v } : {}; };

/**
 * How an exchange stands by your own read of the chains: { end } once it is over for good, else { step, … } with what brings your money back, if anything does.
 * What nobody could read is never an end.
 */
async function standing(s, see, at) {
  const taken = at > s.plan.start_by + PAID_S ? { step: 'alarm', reason: 'unpaid' } : { step: 'waiting', reason: 'payout' };
  const p = await see.funded({ hash: s.hash, recipient: s.recipient, arrives: BigInt(s.plan.arrives), since: beganOf(s) }).catch(() => null); // reason: unread proves nothing, and the other side of the exchange is still looked at
  if (p?.state === 'paid') return { end: 'done' };
  if (s.from === 'base') {
    if (!s.signature) return { end: 'not_sent' }; const l = await see.lockOnBase({ hash: s.hash, owner: s.owner, units: BigInt(s.plan.gives), since: beganOf(s) });
    if (l.state === 'returned') return { end: 'returned' }; if (l.state === 'absent') return l.read_to > s.plan.start_by + PAST_S ? { end: 'not_sent' } : { step: 'waiting' }; return l.state === 'locked' ? { step: 'locked', ...(l.cancel ? { cancel: l.cancel } : {}) } : l.state === 'ended' ? taken : { step: 'waiting', reason: 'unread' };
  }
  const stands = async (transactions) => { let none = transactions.length > 0;
    for (const transaction of transactions) {
      const o = await see.orderOf(transaction).catch(() => undefined); if (o === null || (o && o.hash !== s.hash)) continue; none = false; if (!o) continue; // reason: a transaction nobody shows whole is asked for again
      if (o.state === 'returned' && await see.orderOver(o).catch(() => false)) return { end: 'returned' }; // reason: this is final, so both indexes have to say it
      return { ...(o.state === 'ended' ? taken : { step: ['open', 'reserved'].includes(o.state) ? 'locked' : 'waiting' }), transaction, ...(o.return_to ? { returns_at: o.returns_at, message: returnMessage(o.return_to) } : {}) };
    } return none ? null : { step: 'waiting', reason: 'unread' }; };
  const named = s.transaction ? await stands([s.transaction]) : null; if (named && named.reason !== 'unread') return named; // else: the wallet may have named its message, or a transaction that opened no order of ours, so the lock is searched by its bytes
  const l = await see.lockOf({ owner: s.owner, payload: s.payload, since: beganOf(s), until: s.plan.start_by }); const found = await stands(l.transactions ?? []); if (found?.end || found?.transaction) return found;
  return !named && (l.state === 'absent' || (l.transactions?.length && !found)) ? { end: 'not_sent' } : { step: 'waiting', reason: 'unread' }; // what opened no order was sent back by the contract
}

export async function exchange({ from, units, least, owner, recipient, most_pips, call, sign, keep, state, tell = () => {}, every = 5_000, limit = 30_000, soon = SOON_MS, patience = 3_600, io = {}, clock = now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const see = { funded, lockOf, lockOnBase, orderOf, orderOver, secretOf, time: (side) => (side === 'ton' ? tonTime() : baseTime()), ...io }; let s = state; if (typeof keep !== 'function') throw new Error('keep_missing');
  const said = (step, more = {}) => { new Promise((r) => r(tell({ step, ...more }))).catch(() => {}); }; // reason: whoever is told cannot stop an open exchange
  const save = async (more) => { s = { ...s, ...more }; await keep(s); };
  const ask = async (name, body = {}) => { let t; try { return await Promise.race([call(name, { ...(s?.id ? { id: s.id } : {}), ...body }), new Promise((_, no) => { t = setTimeout(() => no(new Error('late')), limit); })]) ?? { ok: false, reason: 'unreachable' }; } catch { return { ok: false, reason: 'unreachable' }; } finally { clearTimeout(t); } }; // reason: an error may quote the request, and a lost answer is asked for again
  const end = async (name) => { if (s.ended !== name) await save({ ended: name }); return { ok: name === 'done', state: name, id: s.id, gives: s.plan.gives, arrives: s.plan.arrives }; };
  if (s?.ended) return end(s.ended);
  if (!s) {
    const me = accountOf(from, owner); const to = accountOf(other(from), recipient); if (!me || !to) return { ok: false, reason: 'account' };
    const { secret, hash } = see.secretOf(); const want = { from, units: BigInt(units), least: BigInt(least), owner: me, recipient: to, hash, most_pips };
    const r = await ask('plan', { from, units: String(units), least: String(least), owner: me, recipient: to, hash }); if (!r.ok) return { ok: false, reason: r.reason };
    const failed = checkPlan(want, r, { now: clock() }).filter((c) => !c.ok).map((c) => c.check); if (failed.length) return { ok: false, reason: 'plan_failed_checks', failed };
    const { quote_id, gives, arrives, fee, start_by } = r.plan; const order = orderFor(from, want.units, r);
    s = { id: String(r.id), from, owner: me, recipient: to, secret, hash, at: clock(), plan: { quote_id, gives, arrives, fee, start_by: Number(start_by) }, payload: from === 'ton' ? order.messages[0].payload : null }; await save({ signing: true }); // reason: on the disk before the wallet signs, so a stop here never leads to a second order
    said('signing', { relies_on: RELIES[from] }); const signed = signedOf(from, await sign(order)); await save(signed); if (from === 'base' && !signed.signature) said('waiting', { reason: 'wallet_answer' });
  }
  const to = other(s.from); const till = clock() + patience; let looked = 0; let look = null; let own = null; let searched = 0;
  /** the transaction that opened this order, found by the order's own bytes: a wallet may name its message, or nothing */
  const paidBy = async () => { const l = await see.lockOf({ owner: s.owner, payload: s.payload, since: beganOf(s), until: s.plan.start_by }); for (const t of l.transactions ?? []) if ((await see.orderOf(t))?.hash === s.hash) return t; return null; };
  for (; clock() < till; await sleep(every)) {
    if (s.from === 'ton' && !s.started && clock() - searched >= SEARCH_S) { searched = clock(); const t = await paidBy().catch(() => null); if (t && t !== s.transaction) await save({ transaction: t }); } // reason: what is not found yet is searched again
    if ((s.transaction || s.signature) && !s.started) { const r = await ask('start', s.transaction ? { transaction: s.transaction } : { signature: s.signature }); if (r.ok || r.reason === 'started') { await save({ started: true }); said('started'); } else said('waiting', { reason: wordOf(r.reason) }); }
    const r = await ask('next'); const act = r.act ?? {};
    if (r.ok && act.step === 'disclose') {
      const p = await see.funded({ hash: s.hash, recipient: s.recipient, arrives: BigInt(s.plan.arrives), since: beganOf(s) }).catch(() => ({ state: 'unknown' })); const chain = await see.time(to).catch(() => null); // reason: a chain nobody read shows no money and no time, and the secret stays
      if (p.state !== 'funded' || p.posted !== true || BigInt(p.arrives) < BigInt(s.plan.arrives) || !chain || p.ends_at - Math.max(chain, clock()) < LEFT_S[to]) said('not_funded', { reason: chain ? p.state : 'time_unread' });
      else { await save({ released: true }); const given = await ask('release', { secret: s.secret }); said(given.ok ? 'released' : 'releasing', { reason: wordOf(given.reason) }); }
    }
    const ends = r.ok && ENDS.has(act.step); if (!ends && act.step !== 'disclose') said(wordOf(act.step) ?? 'waiting', { reason: wordOf(act.reason ?? r.reason) });
    if (!look && (ends || (clock() - looked >= LOOK_S && (s.released || clock() > s.plan.start_by + PAST_S)))) { looked = clock(); look = standing(s, see, looked).catch(() => ({ step: 'waiting', reason: 'unread' })).then((x) => { own = x; look = null; }); } // reason: unread is no end, and the next look asks again
    if (look) { let t; await Promise.race([look, new Promise((r2) => { t = setTimeout(r2, soon); })]); clearTimeout(t); }
    if (!own) continue; const seen = own; own = null; if (seen.end) return end(seen.end);
    if (seen.transaction && seen.transaction !== s.transaction) await save({ transaction: seen.transaction });
    const due = seen.message && clock() >= seen.returns_at; said(due ? 'return' : seen.step, due ? { message: seen.message } : { ...(seen.reason ? { reason: seen.reason } : {}), ...(seen.cancel ? { cancel: seen.cancel } : {}) });
  }
  return { ok: false, state: 'open', id: s.id };
}
