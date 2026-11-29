# Daruma

**A small, friendly trading agent for HSKSwap that trades only inside limits you set in plain words, writes down what
it is about to do before it does it, and paints in its second eye when the result is in.**

[한국어](README.ko.md)

A daruma doll gets one eye when a goal is set and the other when it is met. Every decision Daruma makes is committed
on HSK Chain before the trade, with the odds it gives itself, and settled against what really happened afterwards.
Decisions it refuses are committed and settled too, and its record of being right decides how much it may trade.

Built for the AI Agent Trading track of the HSK Chain Horizon Hackathon, Seoul.

## Status

In development. The contracts are deployed and source-verified on HSK Chain testnet; nothing is on mainnet yet, and
the agent and the app are not finished, so this README lists no result. Every claim it makes is checked by
`pnpm claims:check`.

| Testnet contract | Address |
|---|---|
| Vault | <!--f:testnet-vault-->0x58767cdfc12aa4b289f2cb330b35960058db58fa<!--/f--> |
| Decision book | <!--f:testnet-book-->0x7d0a905327634f0e48b88bf44518f9c5fff61684<!--/f--> |
| Reference feed | <!--f:testnet-feed-->0xf08ce1b29ac6fe7bcac993738c19484fa66e5592<!--/f--> |

`deployments/` holds the full record; `docs/DEPLOY.md` explains how to check it against the chain.

## What it is built on

- HSK Chain mainnet (chain id <!--f:chain-mainnet-->177<!--/f-->) and testnet (chain id <!--f:chain-testnet-->133<!--/f-->).
- HSKSwap, a Uniswap V3 deployment, reached through its own SwapRouter02 and its official SDK packages.

## Who can change a limit

Only the owner's wallet. The chat reads what you mean and drafts a proposal, and neither the language model nor the
agent can sign it. A tighter limit takes effect when the owner signs it. A looser one is queued in the vault and
applies only after the vault's own delay, which is fixed when the vault is deployed and can be read on chain; the
owner can cancel it until then. The agent's key can swap only through the vault's checks, tighten a limit, stop new
buying and send its heartbeat. It cannot withdraw, loosen a limit, add a pool or change who owns the vault
(`contracts/src/MandateVault.sol`).

## How claims are kept honest

Every number in this README is wrapped in a marker and recomputed from its source by `scripts/claims-check.mts`. A
number the script cannot recompute fails the check. The table of claims and how each is checked is `docs/claims.md`.

## Credits

Daruma is built on work by others, used with permission:

- Repository tooling (lint, format, claims checker structure) adapted from Lingxi.
- OpenZeppelin Contracts, MIT licence, pinned as a submodule at its release <!--f:openzeppelin-version-->5.4.0<!--/f-->.
- forge-std, the Foundry test library, MIT or Apache-2.0 licence, pinned as a submodule.
- Uniswap v4-core, pinned as a submodule at its release <!--f:v4core-version-->4.0.0<!--/f-->: only its `TickMath` and
  `FullMath` libraries (and the two helpers they import), which carry the MIT licence, are used, for the price
  arithmetic in the vault.
- Uniswap's v3-sdk (MIT licence): its swap math (tick, price and swap-step arithmetic and the swap loop) is ported to
  Python in the core, so an arbitrage can be sized against HSKSwap's pools exactly; checked to the unit against
  HSKSwap's own quoter.
- The arbitrage sizing follows the executable-arbitrage walk from the author's own trading research, rebuilt for
  constant-product and concentrated-liquidity pools.
- HSKSwap's official SDK packages, used unmodified as dependencies of the gateway: `@hskswap/sdk-core` (MIT) and
  `@hskswap/smart-order-router` (GPL), the second opinion on every quote.
- The protections (cooldown, stop-loss guard, maximum drawdown and low-profit locks) are ported from freqtrade
  (GPL licence), with its test scenarios, onto the vault's closed trades.
- The app's event stream follows Vibe-Trading's event bus and its client hook (MIT licence), rebuilt with sequence
  numbers.
- The gateway's HTTP layer follows patterns from Hummingbot Gateway (Apache-2.0 licence): Fastify routes with TypeBox
  schemas, a retrying RPC proxy and a fixed set of error codes. It is built on viem (MIT licence).
- The token safety check's fork manager and buy-then-sell test come from Aletheia, an earlier project by the same
  author, adapted to HSKSwap and USDT.
- The price recorder's line-per-frame record and replay follow PaperPit, an earlier project by the same author.
- The validation statistics (deflated Sharpe ratio, probability of backtest overfitting by CSCV, purged
  cross-validation and the hash-chained trial ledger) are copied from the author's own trading research, with its
  tests. Their tests compare against scikit-learn (BSD licence) and purgedcv (MIT) as independent oracles.
- The cost model (round-trip costs, fee schedule, impact bracket, turnover throttle, execution algorithms and
  transaction-cost analysis) is copied from the author's own trading research, with its tests, and adapted to HSKSwap's
  pool fees, exact quotes and gas.
- The chat's number checker and narration screen are adapted from Governor and ARGUS, earlier projects by the same
  author: precision-as-written grounding, the six refusals with a reply built from the facts, per-line source labels,
  the receipt and the translation figure lock. Its "why" answer follows the decision card of the sentiment-trading agent, an earlier project by
  the same author.
- Charts in the chat are always built by the server from real data, the rule QuantDinger (Apache-2.0 licence) keeps for
  its chat.
- The activity trace follows the planning activity panel of nofx (AGPL licence): a plain name per step, with its state
  and time.

This list grows as parts are taken; each entry names its source.

## Licence

MIT. See `LICENSE`.
