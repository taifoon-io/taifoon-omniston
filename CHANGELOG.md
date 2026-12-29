# Changelog

## 0.2.0

- `exchange`, from `@taifoon/omniston/exchange`, runs one whole exchange from the side of the wallet: it checks the order's bytes, signs once, gives the secret out and ends only after its
  own read of the chain, brings USDT back when the service is silent, and goes on after an interruption. `tonTime` gives the time of TON's newest block. From TON it finds the payment by its bytes, whatever hash the wallet names; `rawTransaction` gives the order
  as `@ton/mcp` takes it. `checkPlan` holds a service's plan against what you asked for.
- `orderOf` names the contract a return goes to (`return_to`). An order the other side reserved and then left is returned by the contract that holds the run, 300 s after
  the reservation; `return` gives the message for it. Before, that money had no way back here.
- `lockOf` finds the transactions in which a wallet on TON sent the message of its order, when nobody named them. A message sent twice opens one order; the contract sends the
  second amount back.
- `orderOf` ends in `transaction_unread` when the index does not show the transaction whole. It said that there was no order.
- `orderOf` reads past messages the order's contract refused, so they cannot hide where the order stands.
- An answer of the service in another shape ends the call as `unreadable`. It ended the process.
- `follow` says that an open order is in progress. The service leaves that status out, and it was shown as a dash.
- `return` gives the message that ends an order on TON which did not run and pays its owner back. It finds the order from the transaction that locked the USDT,
  and says when the other side has taken the order, when the money went back, or when it is over.
- `funded` looks back a quarter of an hour. It looked back three minutes, because a block on Base takes 0.2 seconds, not 2.
- `check` reads a ninth fact: the order runs on Omniston's own contracts and code. Before, an order that sent the money to another account passed.
- `check` reads the hash and the recipient of an order from Base at their own places, not anywhere in its bytes.
- `check --from base --owner` says whether the wallet holds and has approved the amount, and gives the call that approves it.
- `funded` with `since`, a time shortly before the order was made, finds a position however long ago it paid. Without it the search ends after a quarter of an hour on Base and after a hundred steps of the contract on TON.
- `return` and `orderOf` say `returned` too when one wallet opened the order and another one paid the USDT in: it goes back to the one that paid.
- `wallet` also says how many transactions of the wallet are mined (`sent`), so a caller can tell when its own approval is in.
- `funded` reads TON too, for an order from Base: two independent indexes have to show the same position.
- Two of the three default providers on Base now search logs over a quarter of an hour, so an order that no side took reads `absent`.
- `funded` looks at every position under a hash and answers for the one that pays or holds the money, not for the first it finds.
- `funded` refuses a position whose payout opens too late to reach its recipient before it can be cancelled.
- `TONCENTER_API_KEY` and `TONAPI_KEY`: your own keys for the two indexes of TON.
- `lockOnBase` reads where the USDC of an order from Base is: not taken, locked, returned in full or paid on.
- `lockOnBase` with `since`, the time the order was made, finds its lock however long ago that was, and says up to which time nothing took the order.
- `sentOnTon` says what became of a signed message to a wallet on TON: sent, with its transaction, or never, once its end is past and neither index knows it.
- The README says what an order from Base needs before it runs, and who returns the USDC when it stops half way.
- `funded` also says whether the position is `posted` to Ethereum.
- A live test runs the whole life of an order from Base on the live contracts, simulated: taken, paid with the secret, returned, and who may do each when.

## 0.1.0

- `quote`, `costs`, `check`, `follow` and `grade`, both ways between USDT on TON and USDC on Base.
- `funded` reads from the chain whether the side on Base is funded, and answers only what two providers or more agree on.
- `check` reads eight facts of an order from its own bytes.
