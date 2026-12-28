// Records what TON's index says about one cross-chain lock, for the offline tests. Usage: node scripts/record-lock.mjs <hash of its transaction> [file]
import { writeFileSync } from 'node:fs';
import { orderOf } from '../src/index.mjs';
const said = {}; const step = ({ account, now, hash, in_msg: m, out_msgs: out, description: d }) => ({ account, now, hash, out_msgs: (out ?? []).map((x) => ({ opcode: x.opcode ?? null, destination: x.destination ?? null, ...(x.opcode === '0x0f8a7ea5' ? { message_content: { body: x.message_content?.body } } : {}) })), in_msg: { source: m?.source ?? null, opcode: m?.opcode ?? null, message_content: { body: m?.message_content?.body } }, description: { aborted: d?.aborted } });
const slim = (j) => (j.traces ? { traces: j.traces.map((t) => ({ transactions: Object.fromEntries(Object.entries(t.transactions).map(([k, x]) => [k, step(x)])) })) } : { transactions: j.transactions.map(step) });
const send = async (url, init) => { const r = await fetch(url, init); if (!r.ok) return r; const j = slim(await r.json()); said[url.split('/v3/')[1]] = j; return { ok: true, json: async () => j }; };
const order = await orderOf(process.argv[2], { send }); if (!order) throw new Error('no cross-chain order');
writeFileSync(new URL(`../test/${process.argv[3] ?? 'lock.json'}`, import.meta.url), `${JSON.stringify({ transaction: process.argv[2], said }, null, 1)}\n`); console.log(order);
