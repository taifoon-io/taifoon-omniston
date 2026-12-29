// Reads the live service; nothing is signed or sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { funded, secretOf } from '../src/index.mjs';
test('the demo prices and checks an order both ways', { timeout: 60_000 }, () => {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/cli.mjs', import.meta.url)), 'demo', '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout); const j = JSON.parse(r.stdout);
  for (const [side, checks] of [[j.from_ton, 14], [j.from_base, 12]]) { assert.equal(side.checks.length, checks); assert.ok(side.checks.every((c) => c.ok)); assert.ok(Number(side.quote.cost_percent) < 5); }
});
test('both TON indexes answer: nothing is locked under a hash nobody used', { timeout: 60_000 }, async () => {
  assert.deepEqual(await funded({ hash: secretOf().hash, recipient: `0:${'5'.repeat(64)}` }), { state: 'absent' });
});
