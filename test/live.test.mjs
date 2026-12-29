// Reads the live service; nothing is signed or sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { funded, orderOf, secretOf } from '../src/index.mjs';
import { exchange } from '../src/exchange.mjs';
test('the demo prices and checks an order both ways', { timeout: 60_000 }, () => {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/cli.mjs', import.meta.url)), 'demo', '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout); const j = JSON.parse(r.stdout);
  for (const [side, checks] of [[j.from_ton, 14], [j.from_base, 12]]) { assert.equal(side.checks.length, checks); assert.ok(side.checks.every((c) => c.ok)); assert.ok(Number(side.quote.cost_percent) < 5); }
});
test('both TON indexes answer: nothing is locked under a hash nobody used', { timeout: 60_000 }, async () => {
  assert.deepEqual(await funded({ hash: secretOf().hash, recipient: `0:${'5'.repeat(64)}` }), { state: 'absent' });
});

// real orders of the past, given to `exchange` as a saved state, with no service to ask: it has to find each one's end by itself
const F = (f) => JSON.parse(readFileSync(new URL(`./${f}.json`, import.meta.url), 'utf8')); const nobody = '7'.repeat(40);
const resumed = async (from, start_by, more) => (await exchange({ from, call: async () => { throw new Error('nobody'); }, keep: () => {}, every: 1_000, soon: 25_000, patience: 50, state: { id: 'x', from, secret: '11'.repeat(32), at: start_by - 200, started: true, signing: true, ...more, plan: { gives: '1', arrives: '1', start_by, ...more.plan } } })).state;
const fromTon = async (transaction) => { const x = await orderOf(transaction); return resumed('ton', x.opened_at + 100, { owner: x.owner, recipient: /^0x[0-9a-f]{40}$/.test(x.recipient) ? x.recipient : `0x${nobody}`, hash: x.hash, transaction }); };
test('real orders from TON end as they did: paid out on Base, and returned', { timeout: 90_000 }, async () => {
  assert.equal(await fromTon('ae3b465dac7f2af5dbf40ee8e04f0c221d109301c200c5003b16bf447ca874ae'), 'done'); assert.equal(await fromTon(F('returned').transaction), 'returned');
});
test('real orders from Base end as they did: paid out on TON, and returned', { timeout: 90_000 }, async () => {
  const { want, said } = F('ton'); const at = Math.max(...Object.values(said).flatMap((j) => j.transactions ?? []).map((t) => t.now ?? t.utime ?? 0)); const signature = '22'.repeat(65);
  assert.equal(await resumed('base', at - 685, { owner: `0x${nobody}`, recipient: want.recipient, hash: want.hash, signature }), 'done');
  const back = F('base-lock').cases[0].want; const [time] = Object.values(F('base-lock').said).flat().filter((l) => l?.data?.includes(back.hash) && l.blockTimestamp).map((l) => Number(l.blockTimestamp));
  assert.equal(await resumed('base', time + 100, { owner: back.owner, recipient: `0:${'7'.repeat(64)}`, hash: back.hash, signature, plan: { gives: String(back.units) } }), 'returned');
});
