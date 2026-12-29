<p align="center">
  <img src="assets/banner.svg" alt="Taifoon for Omniston: TON and Base, both ways" width="100%">
</p>

**Your AI agent reads the live price of moving USDT on TON to USDC on Base, or back, and checks the order's own bytes before anyone signs it, from one command.**

```sh
npx -y @taifoon/omniston
```

No sign-up, no API key. The package holds no key, signs nothing and sends nothing.

## What you run, what you get

| Run | You get |
|---|---|
| `npx -y @taifoon/omniston quote 100` | the live price of moving 100 USDT from TON to Base, and what arrives |
| `npx -y @taifoon/omniston quote 100 --from base` | the same, from Base to TON |
| `npx -y @taifoon/omniston costs` | the cost for five sizes, as a share of the amount |
| `npx -y @taifoon/omniston check 100 --owner <ton-address> --recipient <base-address>` | an order built by the live service, and the checks of its bytes |
| `npx -y @taifoon/omniston follow <quote-id> --owner <address>` | where an order stands |
| `npx -y @taifoon/omniston funded <hash> --recipient <address>` | whether your side, on Base or on TON, is funded, read from the chain by two providers or more |
| `npx -y @taifoon/omniston return <lock-transaction>` | the message that ends an order on TON which did not run and pays its owner back |
| `npx -y @taifoon/omniston grade [decision-id]` | the newest graded jobs on Taifoon, or one grade with its checks |

With no verb it prices and checks an order both ways. Add `--json` for the answer alone. `check` exits 2 when an order must not be signed, and
`funded` exits 2 unless your side is funded.
The network fee on TON is paid in Gram and is shown apart from the cost.

## What `check` reads

[Omniston](https://ston.fi) finds the price and builds the order. Before a wallet signs, `check` reads the order back from its bytes:

| From TON | From Base |
|---|---|
| it is one message | it is for Base |
| the money goes to Omniston's own contract and is released by its own code | it names Omniston's own contracts and their own times |
| the amount you give | your account is the one that gives |
| the amount the other side must fund | the token you give |
| the token and the network you receive on | the amount you give |
| the account that receives | the amount the other side must fund |
| the hash of your secret | the signature also covers the account and the hash |
| only you can get the money back when the order does not run | the account that receives |
| the quote it belongs to | the hash of your secret |
| it goes to your own USDT wallet, computed from your address | |
| it attaches at most 0.5 Gram; what the fees do not use comes back to your wallet | |
| the quote ends within about five minutes, and the fees are 0.03 % and yours, if you take one | the same |

Then it builds the whole order again from your terms and compares: an order that differs in anything else fails too.

An order runs only against a secret. `secretOf()` makes one on your side, and the service is given its hash alone. Release the secret only
once your side is funded: `funded` reads that from the chain, on Base and on TON, while the status that `follow` shows is the service's word.
Whoever knows the secret earlier can have your money released first.

After the secret is out, your money is paid to you by the side that funded it. In the position's last minute somebody else may do it: on Base a
holder of the order contract's access token, on TON a wallet with a permit Omniston signed. Without either you cannot collect it yourself, and after about three minutes the other side can take it back.
For a holder of that token `payoutCall` builds the call on Base. It shows your secret to everybody, so send it only once the secret is out. So an order
relies on that side to finish it: start with amounts you can afford to wait for.

An order from TON that does not run ends after about five minutes. Somebody usually sends its contract the message that pays the
USDT back within seconds. If nobody does, `return` finds your order from the transaction that locked the USDT and gives you the message for its contract. Anyone may send it, no signature is needed, and the money can only go to the wallet that opened the order.

An order from Base is a signature. It runs only if your wallet has approved the USDC to the contract the order names.
`check --from base --owner <your-address>` reads whether it has, and gives you the call that approves exactly this amount.
`check --owner <your-ton-address>` reads whether a wallet on TON holds the USDT and enough Gram. One short of Gram takes the signed message, reports
success and locks nothing.
Until the other side takes the order, your USDC stays in your wallet. If it takes the USDC and then stops, you cannot fetch it back yourself:
the other side returns it after four minutes, or a holder of the order contract's access token does after five. `lockOnBase` in the library gives that holder the call to send.
What nobody has returned after eight days the other side may keep, so ask for its return long before that.

## Your own keys for TON

It works without a key. The two public indexes of TON it reads then answer about one read a second each, and TonAPI a limited number a day; when one
stops answering, `funded` says `unknown`. For steady use set `TONCENTER_API_KEY` and `TONAPI_KEY`. Each goes only to its own index, in a header.

## As a library

```js
import { quote, secretOf, build, checkOrder, unitsOf } from '@taifoon/omniston';

const q = await quote('ton', unitsOf('ton', '100'));     // the best live price
const { secret, hash } = secretOf();                      // keep the secret
const want = { owner, recipient, hash };                  // your wallet on TON (raw form), your account on Base (lower case)
const order = await build(q, want);                       // what your wallet would sign
const safe = checkOrder(q, want, order).every((c) => c.ok);
```

`exchange` runs the whole of it from the side of your wallet, with a service that plans and follows orders:

```js
import { exchange, keepIn, keptIn } from '@taifoon/omniston/exchange';

const file = './exchange.json';                           // holds your secret, readable by you alone
const end = await exchange({
  from: 'ton', units: 100_000_000n, least: 99_500_000n, owner, recipient,
  call: (name, body) => askYourService(name, body),       // plan, start, next, release
  sign: (order) => yourWallet(order),                     // gives { transaction }, or from Base { signature }
  keep: keepIn(file), state: keptIn(file),                // after an interruption it goes on, and never signs twice
});
```

The service's word decides nothing: the order is checked from its bytes before your wallet signs, the secret goes out only once this program's own read of the
chain shows your money locked for long enough, and an exchange ends only as the chain shows it. `end.state` is `done`, `returned`, `not_sent`, or `open` when `patience`
(an hour) is over first; run it again with the same file then. When your USDT can come back from TON, `tell` gets the message that brings it, also when the service is silent.

From TON your wallet need not know the transaction: the payment is found by its bytes. An agent with TON's wallet tools ([`@ton/mcp`](https://www.npmjs.com/package/@ton/mcp))
signs with `(order) => callTool('send_raw_transaction', rawTransaction(order, owner))`, `rawTransaction` from the same file. Run those tools as a program of their own:
loaded into yours they replace Node's network client, and `quote` ends in `unreachable`.

From Base your wallet does two things: it sends the call in `approve`, if there is one, and signs `typed`. With viem:

```js
const sign = async ({ typed, approve }) => {
  if (approve) await walletClient.sendTransaction({ to: approve.to, data: approve.data });
  return { signature: await account.signTypedData(typed) };
};
```

It takes a plain key's signature of 65 bytes, not a smart wallet's. The service starts the order once the approval is on the chain; without it nothing is locked and the exchange ends as `not_sent`.

What no program can check beforehand is what the other side does after it has your secret: it still has to pay you, as said above. Run one program at a time per file.

The library runs in Node from version 22 on and in a Cloudflare Worker with `nodejs_compat`: it reads no file and keeps nothing. `exchange` needs Node, for the file.

An app that brings an order can take a fee of its own, at most 1 %: `quote(from, units, { yours: { address, pips } })`, with `pips` in millionths and
an `address` on the side the money arrives at. `yours` in the answer is the amount, and `arrives` is already smaller by it. The order funds the fee.
What the owner signs does not name your address; the money the other side locks does, and `funded` gives it as `app_fee`: the amount and the address.
On Base the payout that pays the buyer also pays your address. On TON it goes to a contract Omniston keeps for your address and this token, and stays there until that address asks for it: a message with
opcode `0xd5272573`, a 64-bit number, the address to pay and a zero bit, with 0.4 Gram attached, of which nearly all comes back.

## The Taifoon packages

| Package | What it does |
|---|---|
| [`@taifoon/starknet`](https://www.npmjs.com/package/@taifoon/starknet) | pay, grade and prove on Starknet |
| [`@taifoon/avalanche`](https://www.npmjs.com/package/@taifoon/avalanche) | pay, grade and prove on Avalanche C-Chain |
| [`@taifoon/incentiv`](https://www.npmjs.com/package/@taifoon/incentiv) | pay, grade and prove on Incentiv |
| [`@taifoon/cli`](https://www.npmjs.com/package/@taifoon/cli) | the whole Taifoon coordination layer in a terminal |

The networks and tokens are vendored from Taifoon's coord language into [`coord-lang/omniston.json`](coord-lang/omniston.json). The words
the CLI prints live in [`src/words.json`](src/words.json). `npm test` runs offline on recorded orders; `npm run test:live` reads the live service.

MIT licensed.
