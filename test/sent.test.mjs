import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sentOnTon } from '../src/index.mjs';

// the two indexes in their own words, as they answered on 2026-12-29
const NAME = 'c1'.repeat(32); const TX = 'f2'.repeat(32); const END = 1_798_537_000; const center = (body) => ({ ok: true, status: 200, json: async () => body });
const ask = ({ at = [END + 31, END + 31], center: c = { transactions: [] }, api = [404, { error: 'transaction not found' }], message = NAME, valid_until = END } = {}) => sentOnTon({ message, valid_until }, { wait: 0, send: async (url) => {
  const { host, pathname } = new URL(url); if (pathname.endsWith('masterchainInfo')) return center({ last: { gen_utime: String(at[0]) } }); if (pathname.endsWith('masterchain-head')) return center({ gen_utime: at[1] });
  assert.ok(url.includes(NAME)); if (host === 'toncenter.com') { if (c instanceof Error) throw c; return center(c); } return { ok: api[0] === 200, status: api[0], json: async () => api[1] };
} });
test('a message is sent once either index names its transaction', async () => {
  const known = { transactions: [{ hash: Buffer.from(TX, 'hex').toString('base64') }] };
  assert.deepEqual(await ask({ center: known }), { state: 'sent', transaction: TX }); assert.deepEqual(await ask({ api: [200, { hash: TX }] }), { state: 'sent', transaction: TX }); assert.deepEqual(await ask({ center: known, api: [500, {}] }), { state: 'sent', transaction: TX });
});
test('it never was only when both indexes are past its end and neither knows it', async () => {
  assert.deepEqual(await ask(), { state: 'never' });
  for (const x of [{ at: [END + 30, END + 31] }, { at: [END + 31, END + 30] }, { center: new Error('down') }, { center: {} }, { api: [500, {}] }, { api: [404, { error: 'no such method' }] }, { api: [404, null] }, { api: [200, {}] }]) assert.deepEqual(await ask(x), { state: 'unknown' }, JSON.stringify(x));
});
test('without a name or an end nothing is asked', async () => { for (const x of [{ message: 'x' }, { valid_until: null }]) await assert.rejects(ask(x), /no_message/); });
