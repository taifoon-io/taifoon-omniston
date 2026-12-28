import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../bin/cli.mjs', import.meta.url)); const W = JSON.parse(readFileSync(new URL('../src/words.json', import.meta.url), 'utf8'));
const run = (...a) => { const r = spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', env: { ...process.env, OMNISTON_URL: 'ws://127.0.0.1:9' } }); return { code: r.status, out: r.stdout }; };

test('help names every verb, and an unknown verb exits 1', () => {
  const h = run('help'); assert.equal(h.code, 0); for (const v of Object.keys(W.verbs)) assert.ok(h.out.includes(v), v);
  assert.equal(run('nothing').code, 1);
});
test('a wrong side, amount, address or a missing name is refused before anything is read', () => {
  const says = (args, text) => { const r = run(...args); assert.equal(r.code, 1); assert.ok(r.out.includes(text), r.out); };
  says(['quote', '--from', 'mars'], W.refusal.side); says(['quote', '-5'], W.refusal.amount); says(['check', '5', '--owner', 'me'], 'me is no address');
  says(['follow'], W.refusal.no_quote_id); says(['follow', 'ab'], W.refusal.no_owner);
  says(['return'], W.refusal.no_order); says(['return', '0x1'], '0x1 is no address'); says(['funded', 'ab'], W.refusal.no_hash); says(['funded', 'ab'.repeat(32)], W.refusal.no_recipient);
});
test('a service that cannot be reached is named, and scripts get the code', () => {
  assert.ok(run('quote').out.includes(W.reason.unreachable)); assert.deepEqual(JSON.parse(run('quote', '--json').out), { ok: false, error: 'unreachable' });
});
