// The whole life of an order from Base, on the live contracts: the service builds it, a wallet made for this test signs it, and Base simulates the
// rest (eth_simulateV1). The wallet's USDC exists only in the simulation; nothing is sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { keccak_256 } from '@noble/hashes/sha3';
import { BASE_ORDERS, build, checkOrder, quote, secretOf, SIDES } from '../src/index.mjs';

const RPCS = ['https://base-rpc.publicnode.com', 'https://base.drpc.org', 'https://mainnet.base.org']; const USDC = SIDES.base.token.address;
/** who takes the orders from Base, the account that runs it, and the token whose holders may finish or return an order */
const TAKER = '0xfa9c52aef57a22860549583d57fcb89f0ebc44bd'; const RUNS = '0x515e5eff4f4da2c9ec12d5cf5b0a7a1afa5e09a9'; const ACCESS = '0xc8e14d571ad7ec87bed9ec1515c8df4842144c67';
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n; const big = (b) => BigInt(`0x${Buffer.from(b).toString('hex')}`); const kc = (b) => Buffer.from(keccak_256(b));
const word = (x) => Buffer.from(BigInt(x).toString(16).padStart(64, '0'), 'hex'); const hex = (...p) => `0x${Buffer.concat(p).toString('hex')}`; const sel = (s) => kc(Buffer.from(s)).subarray(0, 4); const point = (d) => { const e = createECDH('secp256k1'); e.setPrivateKey(word(d)); return e.getPublicKey().subarray(1); };
const inverse = (a) => { let [r, s, x, y] = [N, a % N, 0n, 1n]; while (s) { const q = r / s; [r, s, x, y] = [s, r - q * s, y, x - q * y]; } return ((x % N) + N) % N; };
/** a signature in the two words the order contract takes: r, and s with its parity bit */
const sign = (key, digest) => { const k = big(randomBytes(31)); const p = point(k); const r = big(p.subarray(0, 32)); let s = (inverse(k) * ((big(digest) + r * key) % N)) % N; let odd = BigInt(p[63] & 1); if (s > N / 2n) { s = N - s; odd ^= 1n; } return [word(r), word(s | (odd << 255n))]; };
async function anyRpc(run) { let why; for (const url of RPCS) try { return await run(async (method, params) => { const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20_000) }); const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result; }); } catch (e) { if (e instanceof assert.AssertionError) throw e; why = e; } throw why; }

test('an order from Base as the service builds it: taken, then paid with the secret or returned, each only in its time', { timeout: 120_000 }, () => anyRpc(async (rpc) => {
  const key = big(randomBytes(31)); const owner = hex(kc(point(key)).subarray(12)); const { secret, hash } = secretOf(); const want = { owner, recipient: `0:${'5a'.repeat(32)}`, hash }; const RAW = 25_000_000n;
  const q = await quote('base', RAW); const built = await build(q, want); assert.ok(checkOrder(q, want, built).every((c) => c.ok)); const m = JSON.parse(built.typed_data).message;
  const order = ['salt', 'maker', 'receiver', 'makerAsset', 'takerAsset', 'makingAmount', 'takingAmount', 'makerTraits'].map((k) => word(m[k])); const digest = await rpc('eth_call', [{ to: BASE_ORDERS, data: hex(sel(`hashOrder((${Array(8).fill('uint256').join()}))`), ...order) }, 'latest']);
  const head = await rpc('eth_getBlockByNumber', ['latest', false]); const at = Math.max(Number(head.timestamp), Math.floor(Date.now() / 1000)) + 4; const ext = Buffer.from(built.order_extension, 'base64');
  const LOCKS = BigInt('0xb400000078000000010000012c000000f00000007800000001'); const TERMS = `(${Array(2).fill('bytes32').concat(Array(6).fill('uint256'), 'bytes').join()})`;
  const terms = (locks) => [Buffer.from(digest.slice(2), 'hex'), Buffer.from(hash, 'hex'), ...[owner, TAKER, USDC, RAW, 600_000_000_000_000n, locks, 0x120, 0].map(word)];
  const [r, vs] = sign(key, Buffer.from(digest.slice(2), 'hex')); const take = hex(Buffer.from('db57b20b', 'hex'), word(0x1c0), ...order, r, vs, word(RAW), word((1n << 255n) | (BigInt(ext.length) << 224n)), word(0x300), ...terms(LOCKS), word(ext.length), ext, Buffer.alloc((32 - (ext.length % 32)) % 32));
  const slots = (list, v) => ({ stateDiff: Object.fromEntries(list.map((n) => [hex(kc(Buffer.concat([word(owner), word(n)]))), hex(word(v))])) });
  const first = (state = {}) => ({ blockOverrides: { time: `0x${at.toString(16)}` }, stateOverrides: { [USDC]: slots([9], RAW), ...state }, calls: [{ from: owner, to: USDC, data: hex(sel('approve(address,uint256)'), word(BASE_ORDERS), word(RAW)) }, { from: RUNS, to: TAKER, data: take }] });
  const run = (blocks) => rpc('eth_simulateV1', [{ blockStateCalls: blocks, validation: false }, 'latest']);
  const [opened] = await run([first()]); assert.deepEqual(opened.calls.map((c) => c.status), ['0x1', '0x1'], 'the order is approved and taken');
  const lock = opened.calls[1].logs.find((l) => l.address.toLowerCase() === USDC && l.topics[1] === hex(word(owner))); assert.equal(BigInt(lock.data), RAW); const position = `0x${lock.topics[2].slice(26)}`; const now = terms(LOCKS | (BigInt(at) << 224n));
  const pay = (s) => ({ from: RUNS, to: TAKER, data: hex(sel(`legacyComplete(address,bytes32,${TERMS})`), word(position), Buffer.from(s, 'hex'), word(0x60), ...now) }); const back = { from: RUNS, to: TAKER, data: hex(sel(`legacyRollback(address,${TERMS})`), word(position), word(0x40), ...now) };
  const own = { from: owner, to: position, data: hex(sel(`publicCancel(${TERMS})`), word(0x20), ...now) }; const keep = { from: TAKER, to: position, data: hex(sel(`rescueFunds(address,uint256,${TERMS})`), word(USDC), word(RAW), word(0x60), ...now) };
  const after = async (seconds, call, state) => { const [c, b] = (await run([first(state), { blockOverrides: { time: `0x${(at + seconds).toString(16)}` }, calls: [call, { from: owner, to: USDC, data: hex(sel('balanceOf(address)'), word(owner)) }] }])).at(-1).calls; return [c.status === '0x1', BigInt(b.returnData)]; };
  const says = async (what, seconds, call, expected, state) => assert.deepEqual(await after(seconds, call, state), expected, what); const token = { [ACCESS]: slots([0, 1, 2], 10n ** 18n) };
  await says('another secret pays nobody', 10, pay('11'.repeat(32)), [false, 0n]); await says('the secret pays the taker', 10, pay(secret), [true, 0n]); await says('up to four minutes', 239, pay(secret), [true, 0n]); await says('and not after them', 241, pay(secret), [false, 0n]);
  await says('the taker cannot return it before four minutes', 239, back, [false, 0n]); await says('and can after them, to its owner', 241, back, [true, RAW]);
  await says('the owner cannot return it', 301, own, [false, 0n]); await says('unless it holds the access token', 301, own, [true, RAW], token); await says('from five minutes on', 299, own, [false, 0n], token);
  await says('a taker cannot keep what nobody returned', 7 * 86_400, keep, [false, 0n]); await says('for eight days', 8 * 86_400 + 1, keep, [true, 0n]);
}));
