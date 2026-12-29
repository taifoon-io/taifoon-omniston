import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quote } from '../src/index.mjs';

/** a service that answers one quote and keeps what it was asked */
const service = (seen) => () => { const ws = { close() {}, send(m) { const { params } = JSON.parse(m); seen.push(params); const ours = Math.floor((9_964_719 * (params.integrator_fee_pips ?? 0)) / 1e6);
  queueMicrotask(() => ws.onmessage({ data: JSON.stringify({ params: { result: { quote_updated: { quote_id: 'a1', input_units: params.input_units, output_units: String(9_964_719 - ours), protocol_fee_units: '2991', integrator_fee_units: String(ours), order: { htlc_hashing_function: 'HASHING_FUNCTION_KECCAK256' } } } } }) })); } }; queueMicrotask(() => ws.onopen()); return ws; };
const BASE = `0x${'Ab'.repeat(20)}`; const TON = `0:${'cd'.repeat(32)}`;

test('a fee of yours is asked for on the side the money arrives at, and the order has to fund it', async () => {
  const seen = []; const q = await quote('ton', 10_000_000n, { yours: { address: BASE, pips: 1000 }, connect: service(seen) });
  assert.deepEqual([seen[0].integrator_address, seen[0].integrator_fee_pips], [{ base: BASE.toLowerCase() }, 1000]);
  assert.deepEqual([q.yours, q.fee, q.arrives, q.funds], [9964n, 2991n + 9964n, 9_964_719n - 9964n, 9_964_719n + 2991n]);
  const plain = []; const p = await quote('base', 10_000_000n, { connect: service(plain) }); assert.equal('integrator_address' in plain[0], false); assert.deepEqual([p.yours, p.fee], [0n, 2991n]);
});
test('a fee without an address on the receiving side, of nothing, in parts of a unit or above 1 % is not asked for', async () => {
  for (const yours of [{ address: TON, pips: 1000 }, { pips: 1000 }, { address: BASE, pips: 0 }, { address: BASE, pips: 1.5 }, { address: BASE, pips: 1005 }, { address: BASE, pips: 10_001 }]) { const seen = []; await assert.rejects(quote('ton', 1n, { yours, connect: service(seen) }), /fee_terms/); assert.equal(seen.length, 0); }
});
