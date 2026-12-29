/**
 * One whole exchange from the side of the wallet: it makes the secret, checks the order's bytes, has the wallet sign, and gives the secret out only once
 * its own read of the chain shows the money locked for you. The service in between is asked, never believed: what it says decides no signature and no secret.
 *
 *   await exchange({ from: 'ton', units, least, owner, recipient, call, sign, keep })   → { state, … }
 *     call(name, body)   one question to an exchange service (plan, start, next, release), its answer as an object
 *     sign(order)        your wallet: { messages, valid_until } → { transaction }, or from Base { typed, approve? } → { signature }
 *     keep(state)        writes the state down before anything can go wrong; it holds your secret. `keepIn(path)` makes one for a file
 *     tell(news)         what happens: { step, reason?, message? }; with `return` comes the message that brings your USDT back, which anybody may send to TON
 *     state              the state of an exchange that was interrupted: it goes on from there and never signs twice
 */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { BASE_ORDERS, SIDES, accountOf, checkOrder, funded, lockOf, other, secretOf } from './index.mjs';

/** the money for you has to stay locked at least this long when the secret goes out, by the side you receive on */
const LEFT_S = Object.freeze({ ton: 120, base: 60 });
/** how far past an order's end a wallet's lock is searched, and how far before the state's time a position */
const PAST_S = 60; const APART_S = 120; const ENDS = new Set(['done', 'returned']);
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
  return (state) => { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); const fd = openSync(`${path}.tmp`, 'w', 0o600); try { writeSync(fd, JSON.stringify(state)); fsyncSync(fd); } finally { closeSync(fd); } renameSync(`${path}.tmp`, path); const d = openSync(dirname(path), 'r'); try { fsyncSync(d); } finally { closeSync(d); } };
}
/** the state `keepIn` wrote, or undefined when there is none yet; a file nobody can read is an error, for it may hold the secret of an open exchange */
export const keptIn = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return undefined; throw new Error('state_unreadable'); } };

export async function exchange({ from, units, least, owner, recipient, most_pips, call, sign, keep, state, tell = () => {}, every = 5_000, patience = 3_600, io = {}, clock = now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const see = { funded, lockOf, secretOf, ...io }; const said = (step, more = {}) => { new Promise((r) => r(tell({ step, ...more }))).catch(() => {}); }; // reason: whoever is told cannot stop an open exchange
  let s = state; if (typeof keep !== 'function') throw new Error('keep_missing');
  const save = async (more) => { s = { ...s, ...more }; await keep(s); };
  const ask = async (name, body = {}) => { try { return await call(name, { ...(s?.id ? { id: s.id } : {}), ...body }) ?? { ok: false, reason: 'unreachable' }; } catch { return { ok: false, reason: 'unreachable' }; } }; // reason: an error may quote the request, and a lost answer is asked for again
  const end = async (name) => { await save({ ended: name }); return { ok: name === 'done', state: name, id: s.id, gives: s.plan.gives, arrives: s.plan.arrives }; };
  if (s?.ended) return end(s.ended);
  if (!s) {
    const me = accountOf(from, owner); const to = accountOf(other(from), recipient); if (!me || !to) return { ok: false, reason: 'account' };
    const { secret, hash } = see.secretOf(); const want = { from, units: BigInt(units), least: BigInt(least), owner: me, recipient: to, hash, most_pips };
    const r = await ask('plan', { from, units: String(units), least: String(least), owner: me, recipient: to, hash }); if (!r.ok) return { ok: false, reason: r.reason };
    const failed = checkPlan(want, r, { now: clock() }).filter((c) => !c.ok).map((c) => c.check); if (failed.length) return { ok: false, reason: 'plan_failed_checks', failed };
    s = { id: r.id, from, owner: me, recipient: to, secret, hash, at: clock(), plan: r.plan, payload: from === 'ton' ? r.sign.messages[0].payload : null }; await save({ signing: true }); // reason: on the disk before the wallet signs, so a stop here never leads to a second order
    said('signing'); await save(await sign(r.sign));
  }
  const till = clock() + patience; const start = () => ask('start', s.transaction ? { transaction: s.transaction } : { signature: s.signature });
  for (; clock() < till; await sleep(every)) {
    if ((s.transaction || s.signature) && !s.started) { const r = await start(); if (r.ok || r.reason === 'started') { await save({ started: true }); said('started'); } else said('waiting', { reason: r.reason }); }
    const r = await ask('next'); const act = r.act ?? {};
    if (r.ok && ENDS.has(act.step)) return end(act.step);
    if (!r.ok && ['not_started', 'no_plan'].includes(r.reason) && clock() > s.plan.start_by + PAST_S) { // the order can no longer run: did the wallet lock anything?
      if (s.released) { said('waiting', { reason: r.reason }); continue; } if (s.from === 'base') return end('not_sent'); const l = await see.lockOf({ owner: s.owner, payload: s.payload, since: s.at, until: s.plan.start_by }).catch(() => ({ state: 'unknown' })); // reason: unread is no proof, and it is asked again
      if (l.state === 'absent') return end('not_sent'); for (const transaction of l.transactions ?? []) if ((await ask('start', { transaction })).ok) { await save({ transaction, started: true }); break; }
      continue;
    }
    if (act.step !== 'disclose') { said(act.step ?? 'waiting', { reason: act.reason ?? r.reason, ...(act.message ? { message: act.message } : {}) }); continue; }
    if (!s.released) { const to = other(s.from); const p = await see.funded({ hash: s.hash, recipient: s.recipient, arrives: BigInt(s.plan.arrives), since: s.at - APART_S }).catch(() => ({ state: 'unknown' })); // reason: a chain nobody read shows no money, and the secret stays
      if (p.state !== 'funded' || p.posted !== true || BigInt(p.arrives) < BigInt(s.plan.arrives) || p.ends_at - clock() < LEFT_S[to]) { said('not_funded', { reason: p.state }); continue; }
      await save({ released: true }); }
    const given = await ask('release', { secret: s.secret }); said(given.ok ? 'released' : 'releasing', { reason: given.reason });
  }
  return { ok: false, state: 'open', id: s.id };
}
