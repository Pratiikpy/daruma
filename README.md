# Daruma

**A small, friendly trading agent for HSKSwap that trades only inside limits you set in plain words, writes down what
it is about to do before it does it, and paints in its second eye when the result is in.**

[한국어](README.ko.md)

A daruma doll gets one eye when a goal is set and the other when it is met. Every decision Daruma makes is committed
on HSK Chain before the trade, with the odds it gives itself, and settled against what really happened afterwards.
Decisions it refuses are committed and settled too, and its record of being right decides how much it may trade.

Built for the AI Agent Trading track of the HSK Chain Horizon Hackathon, Seoul.

## Status

In development. The contracts, the agent and the app are not built or deployed yet, so this README lists no address
and no result. Every claim it makes is checked by `pnpm claims:check`.

## What it is built on

- HSK Chain mainnet (chain id <!--f:chain-mainnet-->177<!--/f-->) and testnet (chain id <!--f:chain-testnet-->133<!--/f-->).
- HSKSwap, a Uniswap V3 deployment, reached through its own SwapRouter02 and its official SDK packages.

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
- HSKSwap's official SDK packages, used unmodified as dependencies of the gateway: `@hskswap/sdk-core` (MIT) and
  `@hskswap/smart-order-router` (GPL), the second opinion on every quote.
- The gateway's HTTP layer follows patterns from Hummingbot Gateway (Apache-2.0 licence): Fastify routes with TypeBox
  schemas, a retrying RPC proxy and a fixed set of error codes. It is built on viem (MIT licence).

This list grows as parts are taken; each entry names its source.

## Licence

MIT. See `LICENSE`.
