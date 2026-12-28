// Records what one provider says about real orders from Base, for the offline tests. Usage: node scripts/record-base-lock.mjs <hash of the locking transaction>...
import { writeFileSync } from 'node:fs';
import { lockOnBase } from '../src/index.mjs';
const RPC = process.env.BASE_RPC ?? 'https://base-rpc.publicnode.com'; const said = {}; const cases = [];
const send = async (rpc, init) => { const r = await fetch(rpc, init); const j = await r.json(); const { method, params } = JSON.parse(init.body); if (j.result !== undefined) said[`${method} ${JSON.stringify(params)}`] = j.result; return { json: async () => j }; };
const call = async (method, ...params) => (await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result;
for (const tx of process.argv.slice(2)) {
  const r = await call('eth_getTransactionReceipt', tx); const l = r.logs.find((x) => x.topics[0].startsWith('0x1140dcf8')); const w = l.data.slice(2).match(/.{64}/g);
  const want = { hash: w[3], owner: `0x${w[4].slice(24)}`, units: String(BigInt(`0x${w[7]}`)), block: `0x${(Number(l.blockNumber) + 1500).toString(16)}` };
  const got = await lockOnBase(want, { rpcs: [RPC], quorum: 1, send }); cases.push({ want, state: got.state }); console.log(tx, got);
}
writeFileSync(new URL('../test/base-lock.json', import.meta.url), `${JSON.stringify({ cases, said }, null, 1)}\n`);
