// Records what one provider says about a finished position on Base, for the offline tests. Usage: node scripts/record-base.mjs <transaction that opened it>
import { writeFileSync } from 'node:fs';
import { BASE_CONTRACT, SIDES, funded, termsOf } from '../src/index.mjs';
const rpc = SIDES.base.rpcs[1]; const said = {};
const send = async (url, init) => { const r = await fetch(url, init); const j = await r.json(); const { method, params } = JSON.parse(init.body); if (j.result !== undefined) said[`${method} ${JSON.stringify(params)}`] = slim(j.result); return { json: async () => j }; };
const log = ({ address, topics, data, blockNumber, transactionHash }) => ({ address, topics, data, blockNumber, transactionHash });
const slim = (x) => (Array.isArray(x) ? x.map(log) : x?.logs ? { status: x.status, blockNumber: x.blockNumber, logs: x.logs.map(log) } : x?.input ? { input: x.input, blockNumber: x.blockNumber } : x?.timestamp ? { number: x.number, timestamp: x.timestamp } : x);
const ask = async (method, ...params) => (await (await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result;
const tx = await ask('eth_getTransactionByHash', process.argv[2]); const receipt = await ask('eth_getTransactionReceipt', process.argv[2]);
const hash = receipt.logs.find((l) => l.address === BASE_CONTRACT).data.slice(66, 130); const { recipient } = termsOf(tx.input.slice(2), hash, 0); const want = { hash, recipient, block: Number(tx.blockNumber) + 5 };
const { state } = await funded(want, { rpcs: [rpc], quorum: 1, send }); if (state !== 'paid') throw new Error(`the position reads ${state}`);
writeFileSync(new URL('../test/base.json', import.meta.url), `${JSON.stringify({ want, said }, null, 1)}\n`);
