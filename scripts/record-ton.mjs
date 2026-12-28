// Records what both TON indexes say about the newest position that paid USDT out, for the offline tests. Usage: node scripts/record-ton.mjs
import { writeFileSync } from 'node:fs';
import { funded, TON_CONTRACT, TON_INDEXES, tonPosition } from '../src/index.mjs';
const said = {}; const send = async (url, init) => { const r = await fetch(url, init); if (!r.ok) return r; const j = await r.json(); said[url] = j; return { ok: true, json: async () => j }; };
const read = async (i, a, n) => { for (let k = 0; k < 6; k++) { const r = await send(i.url(a, n), {}); if (r.ok) return i.take(await r.json()); await new Promise((done) => { setTimeout(done, 1_500); }); } throw new Error('ton_unread'); }; const all = await read(TON_INDEXES[0], TON_CONTRACT, 100);
for (const x of all) {
  const t = x.ok && x.op === '0x7362d09c' ? tonPosition(x.body()) : null; if (!t) continue; const want = { hash: t.hash, recipient: t.recipient }; const f = await funded(want, { send }); if (f.state !== 'paid') continue;
  for (const i of TON_INDEXES) await read(i, f.position, 5);
  // only this position's own steps are kept, in each index's own words
  const mine = { transactions: (j) => j.transactions.filter((y) => { const m = y.in_msg ?? {}; const from = String(m.source?.address ?? m.source ?? '').toLowerCase(); const out = y.out_msgs.map((o) => String(o.destination?.address ?? o.destination ?? '').toLowerCase()); return from === f.position || out.includes(f.position) || String(y.account?.address ?? y.account).toLowerCase() === f.position; }) };
  const keep = ({ account, now, utime, hash, mc_block_seqno, success, aborted, description, in_msg: m, out_msgs }) => { const msg = (o) => o && { source: o.source?.address ? { address: o.source.address } : o.source, destination: o.destination?.address ? { address: o.destination.address } : o.destination, opcode: o.opcode, op_code: o.op_code, raw_body: o.raw_body, message_content: o.message_content && { body: o.message_content.body } };
    return { account: account?.address ? { address: account.address } : account, now, utime, hash, mc_block_seqno, success, aborted, description: description && { aborted: description.aborted }, in_msg: msg(m), out_msgs: out_msgs.map(msg) }; };
  writeFileSync(new URL('../test/ton.json', import.meta.url), `${JSON.stringify({ want, said: Object.fromEntries(Object.entries(said).map(([u, j]) => [u, { transactions: mine.transactions(j).map(keep) }])) }, null, 1)}\n`); console.log(f); process.exit(0);
}
throw new Error('no paid position in the newest hundred steps');
