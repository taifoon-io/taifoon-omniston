import { test } from 'node:test';
import assert from 'node:assert/strict';
import { beginCell } from '@ton/core';
import { lockOf } from '../src/index.mjs';

const OWNER = `0:${'5a'.repeat(32)}`; const body = beginCell().storeUint(0x0f8a7ea5, 32).storeUint(7, 64).endCell(); const other = beginCell().storeUint(0x0f8a7ea5, 32).storeUint(8, 64).endCell(); const TX = 'f2'.repeat(32); const [SINCE, UNTIL] = [1_798_537_000, 1_798_537_200];
const center = ({ at = SINCE + 20, cell = body, aborted = false } = {}) => ({ now: at, hash: Buffer.from(TX, 'hex').toString('base64'), mc_block_seqno: 1, description: { aborted }, in_msg: { opcode: '0x0f8a7ea5', message_content: { body: cell.toBoc().toString('base64') } }, out_msgs: [] });
const api = ({ at = SINCE + 20, cell = body } = {}) => ({ utime: at, hash: TX, success: true, aborted: false, in_msg: { op_code: '0x0f8a7ea5', raw_body: cell.toBoc().toString('hex') }, out_msgs: [] });
const ask = ({ a = [], b = [], head = [UNTIL + 31, UNTIL + 31] } = {}) => lockOf({ owner: OWNER, payload: body.toBoc().toString('hex'), since: SINCE, until: UNTIL }, { wait: 0, send: async (url) => {
  const json = (x) => ({ ok: true, status: 200, json: async () => x }); if (url.endsWith('masterchainInfo')) return json({ last: { gen_utime: String(head[0]) } }); if (url.endsWith('masterchain-head')) return json({ gen_utime: head[1] });
  const x = url.includes('toncenter') ? a : b; if (x instanceof Error) throw x; return json({ transactions: x });
} });
test('the lock is found by its own bytes, on either index, also while the other is down', async () => {
  for (const x of [{ a: [center()] }, { b: [api()] }, { a: new Error('down'), b: [api()] }, { a: [center({ cell: other }), center()] }]) assert.deepEqual(await ask(x), { state: 'sent', transaction: TX });
});
test('it is absent only when both indexes read the whole time and show other messages at most', async () => {
  assert.deepEqual(await ask(), { state: 'absent' }); assert.deepEqual(await ask({ a: [center({ cell: other })], b: [api({ cell: other })] }), { state: 'absent' }); assert.deepEqual(await ask({ a: [center({ at: SINCE - 31 })], b: [api({ at: SINCE - 31 })] }), { state: 'absent' }, 'an earlier one is not this order\'s'); assert.deepEqual(await ask({ a: [center({ aborted: true })] }), { state: 'absent' }, 'one the wallet refused moved nothing');
  const full = Array.from({ length: 100 }, () => center({ cell: other })); for (const x of [{ head: [UNTIL + 30, UNTIL + 31] }, { head: [UNTIL + 31, UNTIL + 30] }, { a: new Error('down') }, { a: full }]) assert.deepEqual(await ask(x), { state: 'unknown' });
});
