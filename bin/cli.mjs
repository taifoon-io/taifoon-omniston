#!/usr/bin/env node
// taifoon-omniston: USDT on TON and USDC on Base, both ways through Omniston, from a terminal. It reads and checks; it holds no key, signs
// nothing and sends nothing. Every word it prints comes from src/words.json.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { SIDES, accountOf, build, checkOrder, coord, follow, funded, orderOf, other, quote, returnMessage, secretOf, tonWallet, unitsOf, wallet } from '../src/index.mjs';

const W = JSON.parse(readFileSync(new URL('../src/words.json', import.meta.url), 'utf8'));
const COORD = process.env.TAIFOON_COORD ?? 'https://coord.taifoon.dev';
const SIZES = ['5', '25', '100', '500', '1000']; const START = '100';
const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const has = (name) => argv.includes(`--${name}`);
const pos = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--') && argv[i - 1] !== '--json'));
const fill = (tpl, vars = {}) => tpl.replace(/\{(\w+)\}/g, (m, k) => (vars[k] ?? m));
const refuse = (key, vars) => { throw new Error(fill(W.refusal[key], vars)); };
const dec = (n, d) => { const s = String(n).padStart(d + 1, '0'); return `${s.slice(0, -d)}.${s.slice(-d)}`.replace(/\.?0+$/, ''); };
const money = (side, n) => `${dec(n, SIDES[side].token.decimals)} ${SIDES[side].token.symbol}`;
const share = (q) => (Number(q.cost * 1_000_000n / q.gives) / 10_000).toFixed(2);

const sideOf = () => { const s = flag('from') ?? 'ton'; return Object.hasOwn(SIDES, s) ? s : refuse('side'); };
const amountOf = (side, a) => unitsOf(side, a) ?? refuse('amount');
const account = (side, given, make) => (given === undefined ? make() : accountOf(side, given) ?? refuse('account', { account: given, side: SIDES[side].network }));
/** an address nobody holds, for a check that names none */
const nobody = (side) => (side === 'ton' ? `0:${randomBytes(32).toString('hex')}` : `0x${randomBytes(20).toString('hex')}`);
const shown = (q) => ({ from: SIDES[q.from].network, to: SIDES[q.to].network, gives: money(q.from, q.gives), arrives: money(q.to, q.arrives), cost: dec(q.cost, 6), cost_percent: share(q), omniston_fee: money(q.to, q.fee),
  ...(q.from === 'ton' ? { gas_estimate_gram: dec(q.ton_gas, 9) } : {}), seconds: q.seconds, start_by: new Date(q.start_by * 1000).toISOString(), quote_id: q.quote_id });
const quoted = (q) => fill(W.last.quote, { gives: money(q.from, q.gives), arrives: money(q.to, q.arrives), from: q.from.toUpperCase(), to: q.to.toUpperCase(), seconds: q.seconds, cost: dec(q.cost, 6), share: share(q),
  gas: q.ton_gas > 0n ? fill(W.last.gas, { gas: dec(q.ton_gas, 9) }) : '' });

async function checked(side, amount) {
  const units = amountOf(side, amount); const to = other(side);
  const { hash } = secretOf(); // the secret is dropped here: an order checked this way can never be released
  const want = { owner: account(side, flag('owner'), () => nobody(side)), recipient: account(to, flag('recipient'), () => nobody(to)), hash };
  const q = await quote(side, units); const built = await build(q, want); const checks = checkOrder(q, want, built); const bad = checks.filter((c) => !c.ok);
  const w = !flag('owner') || bad.length ? null : side === 'base' ? await wallet({ owner: want.owner, units }) : await tonWallet({ owner: want.owner, units, attach: built.messages[0].send_amount });
  const own = w && (w.holds === undefined ? w : { ...w, holds: money(side, w.holds), ...(side === 'base' ? { approved: money(side, w.approved) } : { gram: dec(w.gram, 9), need: dec(w.need, 9) }) });
  return { out: { ...shown(q), owner: want.owner, recipient: want.recipient, checks, ...(own ? { wallet: own } : {}) }, refused: bad.length > 0,
    last: w && w.state !== 'ready' ? fill(W.last[`wallet_${w.state}`], { passed: checks.length }) : bad.length ? fill(W.last.check_bad, { failed: bad.map((c) => c.check).join(', ') }) : fill(W.last.check_ok, { passed: checks.length, checks: checks.length }) };
}

/** each verb answers { out, last, refused? }: the JSON a script reads, the one line a person shares, and exit 2 when an order must not be signed */
const verbs = {
  async quote() { const side = sideOf(); const q = await quote(side, amountOf(side, pos[1] ?? START)); return { out: shown(q), last: quoted(q) }; },
  async costs() {
    const side = sideOf(); const got = await Promise.allSettled(SIZES.map((a) => quote(side, unitsOf(side, a)))); const qs = got.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    if (!qs.length) throw got[0].reason;
    const best = qs.reduce((a, b) => (Number(share(b)) < Number(share(a)) ? b : a));
    return { out: { from: SIDES[side].network, to: SIDES[other(side)].network, sizes: got.map((r, i) => (r.status === 'fulfilled' ? { gives: SIZES[i], arrives: dec(r.value.arrives, 6), cost: dec(r.value.cost, 6), cost_percent: share(r.value) } : { gives: SIZES[i], reason: r.reason.message })) },
      last: fill(W.last.costs, { best: dec(best.gives, 6), token: SIDES[side].token.symbol, share: share(best) }) };
  },
  check: () => checked(sideOf(), pos[1] ?? START),
  async follow() {
    if (!pos[1]) refuse('no_quote_id'); if (!flag('owner')) refuse('no_owner'); const side = sideOf();
    const o = await follow(side, pos[1], account(side, flag('owner'))); return { out: o, last: fill(W.last.follow, { status: o.status ?? '—' }) };
  },
  async funded() {
    const hash = /^(0x)?([0-9a-f]{64})$/i.exec(pos[1] ?? '')?.[2].toLowerCase() ?? refuse('no_hash'); if (!flag('recipient')) refuse('no_recipient');
    const side = accountOf('ton', flag('recipient')) ? 'ton' : 'base';
    const arrives = flag('arrives') === undefined ? 0n : amountOf(side, flag('arrives')); const f = await funded({ hash, recipient: account(side, flag('recipient')), arrives });
    const left = f.ends_at ? Math.max(0, Math.round(f.ends_at - Date.now() / 1000)) : 0;
    const out = f.position ? { state: f.state, arrives: money(side, f.arrives), ends_at: new Date(f.ends_at * 1000).toISOString(), position: f.position, transaction: f.transaction, posted: f.posted, providers: f.providers } : f;
    return { out, refused: f.state !== 'funded', last: fill(W.last[`side_${f.state}`], { arrives: out.arrives, left, providers: f.providers }) };
  },
  async return() {
    const named = pos[1] ?? refuse('no_order'); if (!/^(0x)?[0-9a-f]{64}$/i.test(named)) { const order = account('ton', named); return { out: { order, message: returnMessage(order) }, last: W.last.return }; }
    const o = await orderOf(named.replace(/^0x/i, '').toLowerCase()); if (!o) refuse('no_such_lock');
    const out = { order: o.order, owner: o.owner, state: o.state, returns_at: new Date(o.returns_at * 1000).toISOString(), ...(o.return_to && ['open', 'reserved'].includes(o.state) ? { message: returnMessage(o.return_to) } : {}) };
    return { out, refused: !out.message, last: o.state === 'open' ? W.last.return : W.last[`return_${o.state}`] };
  },
  async grade() {
    if (pos[1]) {
      const d = await coord(`/v1/judge/decisions/${encodeURIComponent(pos[1])}`); if (!d.decision) throw new Error(d.code ?? d.error ?? 'decision_not_found');
      const x = d.decision; const checks = x.code_checks ?? [];
      return { out: { id: x.id, kind: x.kind, verdict: x.verdict, reason: x.reason, code_checks: checks, digest: x.digest }, last: fill(W.last.grade_one, { verdict: x.verdict, passed: checks.filter((c) => c.ok).length, checks: checks.length, url: `${COORD}/v1/judge/decisions/${x.id}` }) };
    }
    const j = await coord('/v1/jev/jobs?limit=5'); if (!Array.isArray(j.jobs)) throw new Error(j.code ?? j.error ?? 'jobs_unread');
    const jobs = j.jobs.map((x) => ({ decision_id: x.decision_id, verdict: x.verdict, digest: x.digest })); return { out: { jobs }, last: fill(W.last.grade_jobs, { count: jobs.length, id: jobs[0]?.decision_id ?? '<decision-id>' }) };
  },
  async demo() {
    const sides = Object.keys(SIDES); const all = await Promise.all(sides.flatMap((s) => [quote(s, unitsOf(s, START)).then((q) => ({ out: shown(q), last: quoted(q) })), checked(s, START)]));
    return { out: Object.fromEntries(sides.map((s, i) => [`from_${s}`, { quote: all[2 * i].out, checks: all[2 * i + 1].out.checks }])), refused: all.some((a) => a.refused), last: all.map((a) => a.last).join('\n') };
  },
};

const help = [W.usage, ...Object.entries(W.verbs).map(([v, what]) => `  ${v}\n      ${what}`), `  ${W.json}`].join('\n');
const cmd = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'demo';
if (cmd === 'help' || has('help')) console.log(help);
else if (!Object.hasOwn(verbs, cmd)) { console.log(help); process.exitCode = 1; }
else {
  try {
    const { out, last, refused } = await verbs[cmd](); if (refused) process.exitCode = 2;
    console.log(has('json') ? JSON.stringify(out, null, 2) : `# ${cmd}\n${JSON.stringify(out, null, 2)}\n${last}`);
  } catch (e) {
    process.exitCode = 1; const reason = W.reason[e.message] ?? e.message;
    console.log(has('json') ? JSON.stringify({ ok: false, error: e.message }) : `# ${cmd}\n${fill(W.last.failed, { verb: cmd, reason })}`);
  }
}
