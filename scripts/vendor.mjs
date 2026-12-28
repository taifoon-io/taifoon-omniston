#!/usr/bin/env node
// Writes coord-lang/omniston.json from the coord language's generated exports, the only place this repo gets its networks and tokens from.
//   COORD_GEN=<coord checkout>/lang/gen node scripts/vendor.mjs [--check]
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = fileURLToPath(new URL('../coord-lang/omniston.json', import.meta.url));
const SIDES = { ton: 'tvm:-239', base: 'eip155:8453' };
const GEN = process.env.COORD_GEN;
if (!GEN) { process.stderr.write('vendor: set COORD_GEN to the lang/gen folder of a coord checkout\n'); process.exit(2); }
const { pay_tokens } = JSON.parse(readFileSync(join(GEN, 'settle-rule.json'), 'utf8'));
const side = (network) => { const t = pay_tokens?.[network]; if (!t) throw new Error(`vendor: the settle rule names no pay token on ${network}`); return { network, token: { symbol: t.symbol, address: t.address.toLowerCase(), decimals: t.decimals } }; };
/** the providers on Base that answer log searches over many blocks, with their quorum: the register's own list for that kind of read */
const logs = JSON.parse(readFileSync(join(GEN, 'sign.json'), 'utf8')).purposes?.['payout.root']?.claims?.backing;
if (`eip155:${logs?.chain}` !== SIDES.base || !logs.rpcs?.length || !logs.quorum) throw new Error('vendor: no providers for log searches on Base');
const sides = Object.fromEntries(Object.entries(SIDES).map(([k, n]) => [k, side(n)])); sides.base = { ...sides.base, rpcs: logs.rpcs, quorum: logs.quorum };
const text = `${JSON.stringify({ generated_from: 'coord lang/gen/settle-rule.json (pay_tokens) and sign.json (providers for log searches), by scripts/vendor.mjs; never edit by hand', sides }, null, 2)}\n`;
if (!process.argv.includes('--check')) writeFileSync(OUT, text);
else if (readFileSync(OUT, 'utf8') !== text) { process.stderr.write('vendor: coord-lang/omniston.json differs from the coord language (node scripts/vendor.mjs)\n'); process.exit(1); }
process.stdout.write('vendor: coord-lang/omniston.json is current\n');
