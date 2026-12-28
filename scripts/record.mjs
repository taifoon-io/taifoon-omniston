// Records one live order each way for the offline tests: throwaway accounts, a secret nobody keeps. Usage: node scripts/record.mjs
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { build, other, quote, secretOf } from '../src/index.mjs';
const at = { ton: `0:${randomBytes(32).toString('hex')}`, base: `0x${randomBytes(20).toString('hex')}` };
const text = (o) => JSON.parse(JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? `${v}n` : v)));
const orders = await Promise.all(['ton', 'base'].map(async (from) => { const q = await quote(from, 25_000_000n); const want = { owner: at[from], recipient: at[other(from)], hash: secretOf().hash }; return { quote: text(q), want, built: await build(q, want) }; }));
writeFileSync(new URL('../test/orders.json', import.meta.url), `${JSON.stringify(orders, null, 1)}\n`);
