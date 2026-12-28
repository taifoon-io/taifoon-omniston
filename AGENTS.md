# Taifoon for Omniston: notes for coding agents

The SDK (`src/index.mjs`) and CLI (`bin/cli.mjs`) that price, build, check and follow an Omniston order between USDT on TON and USDC on Base.

- Nothing here holds a key, signs or sends. Never put a key, a signature or a secret in this repo.
- Every word the CLI prints is in `src/words.json`. Networks and tokens come only from `coord-lang/omniston.json` (`scripts/vendor.mjs`).
- Tests: `npm test` (offline, on `test/orders.json`, recorded by `scripts/record.mjs`), `npm run test:live`. Guard: `node bin/public-check.mjs`.
