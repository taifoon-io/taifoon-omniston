import { test } from 'node:test';
import assert from 'node:assert/strict';
import { beginCell } from '@ton/core';
import { lockOf } from '../src/index.mjs';

const OWNER = `0:${'5a'.repeat(32)}`; const body = beginCell().storeUint(0x0f8a7ea5, 32).storeUint(7, 64).endCell(); const other = beginCell().storeUint(0x0f8a7ea5, 32).storeUint(8, 64).endCell(); const TX = 'f2'.repeat(32); const [SINCE, UNTIL] = [1_798_537_000, 1_798_537_200];
const center = ({ at = SINCE + 20, cell = body, aborted = false, tx = TX, lt = '9' } = {}) => ({ now: at, lt, hash: Buffer.from(tx, 'hex').toString('base64'), mc_block_seqno: 1, description: { aborted }, in_msg: { opcode: '0x0f8a7ea5', message_content: { body: cell.toBoc().toString('base64') } }, out_msgs: [] });
const api = ({ at = SINCE + 20, cell = body } = {}) => ({ utime: at, hash: TX, success: true, aborted: false, in_msg: { op_code: '0x0f8a7ea5', raw_body: cell.toBoc().toString('hex') }, out_msgs: [] });
const asked = []; const ask = ({ a = [], b = [], head = [UNTIL + 31, UNTIL + 31] } = {}) => lockOf({ owner: OWNER, payload: body.toBoc().toString('hex'), since: SINCE, until: UNTIL }, { wait: 0, send: async (url) => {
  const json = (x) => ({ ok: true, status: 200, json: async () => x }); if (url.endsWith('masterchainInfo')) return json({ last: { gen_utime: String(head[0]) } }); if (url.endsWith('masterchain-head')) return json({ gen_utime: head[1] });
  const x = url.includes('toncenter') ? a : b; if (x instanceof Error) throw x; asked.push(url); return json({ transactions: typeof x === 'function' ? x(url) : x });
} });
test('the lock is found by its own bytes, on either index, also while the other is down', async () => {
  for (const x of [{ a: [center()] }, { b: [api()] }, { a: new Error('down'), b: [api()] }, { a: [center({ cell: other }), center()] }]) assert.deepEqual(await ask(x), { state: 'sent', transactions: [TX] });
});
test('it is absent only when both indexes read the whole time and show other messages at most', async () => {
  assert.deepEqual(await ask(), { state: 'absent' }); assert.deepEqual(await ask({ a: [center({ cell: other })], b: [api({ cell: other })] }), { state: 'absent' }); assert.equal((await ask({ a: [center({ at: SINCE - 900 })] })).state, 'sent', 'the bytes decide, whatever the clocks say'); assert.deepEqual(await ask({ a: [center({ aborted: true })] }), { state: 'absent' }, 'one the wallet refused moved nothing');
  const full = Array.from({ length: 100 }, () => center({ cell: other })); for (const x of [{ head: [UNTIL + 30, UNTIL + 31] }, { head: [UNTIL + 31, UNTIL + 30] }, { a: new Error('down') }, { a: () => full }]) assert.deepEqual(await ask(x), { state: 'unknown' });
});
test('a message sent twice gives both, the older one first; a busy wallet is read page by page', async () => {
  const [one, two] = ['a1'.repeat(32), 'b2'.repeat(32)]; assert.deepEqual(await ask({ a: [center({ tx: two }), center({ tx: one })] }), { state: 'sent', transactions: [one, two] });
  const noise = Array.from({ length: 100 }, (_, i) => center({ cell: other, lt: String(1_000 - i) })); const pages = (url) => (url.includes('end_lt=900') ? [center({ at: SINCE + 1 })] : noise); assert.deepEqual(await ask({ a: pages }), { state: 'sent', transactions: [TX] });
  const quiet = (url) => (url.includes('end_lt=900') ? [center({ cell: other, at: SINCE - 301 })] : noise); assert.deepEqual(await ask({ a: quiet }), { state: 'absent' });
});
