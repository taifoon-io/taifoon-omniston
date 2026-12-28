# Changelog

## 0.2.0

- `return` gives the message that ends an order on TON which did not run and pays its owner back. It finds the order from the transaction that locked the USDT,
  and says when the other side has taken the order or it is over.
- `funded` looks back a quarter of an hour. It looked back three minutes, because a block on Base takes 0.2 seconds, not 2.
- `funded` reads TON too, for an order from Base: two independent indexes have to show the same position.
- The README says what an order from Base needs before it runs, and who returns the USDC when it stops half way.
- `funded` also says whether the position is `posted` to Ethereum.

## 0.1.0

- `quote`, `costs`, `check`, `follow` and `grade`, both ways between USDT on TON and USDC on Base.
- `funded` reads from the chain whether the side on Base is funded, and answers only what two providers or more agree on.
- `check` reads eight facts of an order from its own bytes.
