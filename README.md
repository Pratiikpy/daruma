# Daruma

**A small trading agent for HSKSwap that trades only inside limits you set in plain words, commits each decision on
HSK Chain before it acts, and lets anyone check every step.**

[한국어](README.ko.md)

A daruma doll gets one eye painted when a goal is set and the other when it is met. Daruma works the same way: each
decision is committed on chain before the trade, with odds the agent measures from the pool's own history, then
revealed and settled against what actually happened. Decisions it refuses are committed and settled too, so its record shows what it chose
not to do as well as what it did.

Built for the AI Agent Trading track of the HSK Chain Horizon Hackathon, Seoul.

## What it does

- **Your money stays in your own vault.** A contract you own holds the funds. The agent's key can swap only through
  the vault's checks, tighten a limit, stop new buying and send its heartbeat. It cannot withdraw, loosen a limit, add
  a pool or change who owns the vault (`contracts/src/MandateVault.sol`). The funds sit in a vault rather than your
  wallet because the rules that guard a position after it is bought need the position where the contract can see and
  sell it: the daily loss limit is measured on the vault's value, and a stop or a silent agent lets anyone close it.
- **You set the limits in words.** Type "trade less often" or "never put more than twenty USDT in one trade" in the
  chat. The chat drafts a proposal card; neither the chat nor the agent can sign it. A tighter limit
  applies when your wallet signs it. A looser one waits in the vault for its fixed delay, and you can cancel it until
  then.
- **Every decision is committed before the trade.** The agent writes what it is about to do to the decision book on
  chain, then trades, then reveals, then the book settles it against the price that followed. Its record of being
  right decides how much it may trade.
- **The vault checks the trade again.** Whatever the agent decides, the vault itself refuses a swap outside your
  limits, at a price too far from the world's, or after the agent has gone silent.
- **It never swaps in the pool's own price for a missing one.** A pool's spot price is the one price a single swap can
  move, so a guard that falls back to it when its reference is missing guards nothing. When Daruma's world price, the
  pool's average or a quote is missing, stale or down, it refuses the trade and records why; where a figure cannot be
  valued, such as gas without an average for HSK's pool, it is left out and marked, never replaced by spot. The test
  that fails if any price path does otherwise is `core/tests/test_no_spot_fallback.py`.
- **Anyone can check it.** The proof page recomputes the agent's signed record in your browser, lets you try to break
  the vault with real calls at the latest block, and replays any ruling. Nothing needs an account or a wallet to read.

## What it found

The agent's one directional idea is tested before it is allowed to trade, and the evidence is committed.

- **Buying WHSK when HSKSwap sits below the world price loses money.** On <!--f:twin-frames-->166<!--/f-->
  frames recorded on HSK Chain mainnet over <!--f:twin-hours-->22.2<!--/f--> hours, the idea traded with no limits
  made <!--f:twin-ungoverned-trades-->21<!--/f--> trades and lost <!--f:twin-ungoverned-loss-->4.82<!--/f--> USDT at its
  tightest setting. Under Daruma's gates the same signals made <!--f:twin-governed-trades-->4<!--/f--> trades and lost
  <!--f:twin-governed-loss-->0.55<!--/f--> USDT. It lost at every one of its
  <!--f:twin-hsk-settings-->12<!--/f--> settings, so the agent does not trade it, and says so on its desk. The same idea
  for ETH and BTC never fired. Evidence: [`evidence/view/twin.json`](evidence/view/twin.json), recomputed from the raw
  frames in [`evidence/raw/177`](evidence/raw/177) by the command below.
- **The pools are often stale, not cheap.** The spread watch records each pool's price beside the world's, with the
  full round-trip cost. In the latest committed frame (mainnet block <!--f:spread-block-->30,818,295<!--/f-->) every
  apparent gap came from a pool no swap had moved for minutes. The agent traded none of them: it stood down on WHSK
  and only watched the others. Evidence: that frame in [`evidence/raw/177`](evidence/raw/177), every figure printed by
  the second command below.
- **Arbitrage between HSKSwap and the other venues does not pay for its gas yet.** In the same frame the best
  executable arbitrage would have earned <!--f:spread-arb-gross-->0.000345<!--/f--> USDT against
  <!--f:spread-arb-gas-->0.011996<!--/f--> USDT of gas, so the kernel refused it. The executor is built and
  fork-tested, and waits for a gap worth its gas.
- **A decision costs about a million gas, and the kernel now prices it from that measurement.** Two decisions on the
  real path on a fork of testnet used up to <!--f:gas-cycle-measured-->1,060,158<!--/f--> gas units for the commit,
  reveal, swap and settlement, read from their receipts. The kernel had priced a decision below that, so its limit on
  gas as a share of a trade was looser than it said; it now prices each decision at
  <!--f:gas-cycle-priced-->1,328,750<!--/f--> units from the measurement, a correction. At mainnet's
  base fee and HSK's price at block <!--f:gas-mainnet-block-->30,871,194<!--/f--> a measured decision costs
  <!--f:gas-mainnet-fee-->0.042<!--/f--> USDT, so the smallest buy the kernel allows is
  <!--f:gas-smallest-buy-->2.64<!--/f--> USDT. Evidence: [`evidence/gas`](evidence/gas).
- **Every hypothesis was registered before it was tested.** The trial registry
  ([`evidence/registry/trials.jsonl`](evidence/registry/trials.jsonl)) is hash-chained: each setting tried is
  recorded before its result, so a run cannot be dropped quietly.

Reproduce the twin, then the spread watch's frame, from the committed frames:

```sh
uv run --project core python -m daruma_core.analysis twin --seeds 1000 --check
uv run --project core python -m daruma_core.execution evidence/raw/177 --at 1795983725051
```

## Corrections

Daruma's own claims that the evidence showed wrong, and what changed.

- **The world price could widen when a source was dropped.** An early test claimed that dropping an outlying exchange
  can only narrow the fused price's range. Under a median cut that is false: the median moves and can re-admit a
  source. The property test now states what holds instead (`core/tests/test_reference.py`).
- **A weight cap that capped nothing.** The first cap on any one exchange's weight did nothing when a single exchange
  dominated. It is now solved by water filling, and tested with one venue holding nearly all the depth.
- **APRO publishes more than HSK.** An early note said APRO's feed on HSK Chain covers HSK only. It also publishes BTC
  and ETH against the dollar; Daruma reads all three as a slow, second check (`core/tests/test_world_pools.py`).
- **Gas that rounded to nothing.** The arbitrage check priced a trade's gas in USDT and rounded it down, so a very
  cheap gas cost became zero and the profit test passed with a fee ceiling no transaction could meet. Gas now rounds
  up, and the kernel refuses any trade whose gas it could not price (`core/tests/test_kernel_arb.py`).
- **Paper mode's gas was far too cheap.** A fork of mainnet lowers its base fee in every empty block, so paper trades
  paid a small fraction of mainnet's gas. The fork now starts at mainnet's base fee and is held there every second
  (`core/tests/test_paper_sync.py`).

## Where it runs

- **HSK Chain testnet** (chain id <!--f:chain-testnet-->133<!--/f-->), live at https://daruma.knole.me: the contracts are deployed. The decision book and
  the reference feed are source-verified on the explorer; the vault and its five libraries are not yet, because the
  explorer refuses an upload that large. The agent runs
  there unattended: with no trade signalled it still takes a decision every hour, measuring the odds from the pool's
  history, and a refusal is committed, revealed and settled like a trade. Every decision is on the proof page.
- **Paper mode**: the whole product on a fork of HSK Chain mainnet (chain id <!--f:chain-mainnet-->177<!--/f-->), kept
  on mainnet's prices and gas by a labelled sync trader. Every screen and every API answer says it is paper.
- **HSK Chain mainnet**: not deployed yet.

| Testnet contract | Address |
|---|---|
| Vault | <!--f:testnet-vault-->0xfac2ca70df72bfa6a1bf8745d606f59f93e1caeb<!--/f--> |
| Decision book | <!--f:testnet-book-->0x5bf91f17a58b077bb061dab67547664a19921912<!--/f--> |
| Reference feed | <!--f:testnet-feed-->0x5defdd862f1fd097cd71d21b9f03ae6f7051da7b<!--/f--> |

`deployments/` holds the full record, and [`docs/DEPLOY.md`](docs/DEPLOY.md) shows how to check it against the chain.

## What it does not do yet

- **No language model is switched on.** The chat answers and drafts its cards from code, and every figure is computed.
  A model's second path is built and tested against recorded replies, and stays off until a model and its key are
  chosen.
- **The book scores every claim alike.** A claim at long odds that comes true counts as much as a bold one, so the
  calibration that sizes trades could be lifted by many easy claims. The agent states one claim an hour, with odds
  measured from the pool's history, but the contract does not yet weigh a claim by how much it says.
- **The testnet price window is short.** The plan asks for half an hour of the pool's average price; the testnet pool
  keeps only a few minutes of history, so the vault averages over what there is.
- **An owner's rule is read at the latest block,** not a finalized one. The vault checks the owner's price again at the
  fill, so a block that later disappears cannot make a fill worse than the owner's price.
- **The vault's own source is not verified on the explorer yet,** and nothing runs on mainnet or on a public site yet.

## How one trade happens

1. **Read.** The agent reads the pool, the world price from several exchanges, the vault and its limits, all at one
   block.
2. **Rule.** The kernel's gates rule on the trade: freshness, size, price, the day's losses, frequency, cost and the
   agent's own record. The trade is simulated before it is sent. Every gate's verdict goes into a signed record.
3. **Commit.** The decision is committed on chain before the trade, and the vault accepts only the trade it committed
   to.
4. **Check again.** The vault checks your limits once more on chain and reverts anything outside them. Then the
   decision is revealed, and later settled against the price that followed.

## Check it yourself

- The proof page verifies the signed record in your browser, tries the vault with real calls, and replays rulings.
- `pnpm claims:check` recomputes every claim and every number in this README from its source.
- The twin command above recomputes the hypothesis test from the raw frames.

## Run it

You need Node at the version CI uses (`.github/workflows/ci.yml`), pnpm at the version `package.json` names, uv
(Python's package manager) and Foundry. The fork tests and paper mode need anvil <!--f:anvil-min-->1.10.1<!--/f--> or later, named by
`DARUMA_ANVIL` when the anvil on your path is older (CI installs it beside forge <!--f:forge-ci-->1.7.1<!--/f-->, which builds the contracts).
Install everything, then run every check CI runs:

```sh
pnpm install
pnpm ci:local
```

Paper mode starts the whole product on a fork of mainnet, deployed and configured by the same tools as live:

```sh
uv run --project core python -m daruma_core.paper start
```

## Tests

Every number below is counted from each runner's own listing and checked by `pnpm claims:check`, so it is the count CI
runs.

| Kind | Tests | What they cover |
|---|---|---|
| Unit | <!--f:tests-unit-->1,623<!--/f--> | the kernel, the planner, the ledger, the chat's checks, the screens' logic |
| Property | <!--f:tests-property-->8<!--/f--> | fuzzed contract calls and generated inputs for the price fusion |
| Invariant | <!--f:tests-invariant-->4<!--/f--> | the vault's rules under random sequences of calls, on a fork |
| Fork | <!--f:tests-fork-->164<!--/f--> | the whole path on local forks of HSK Chain: deploy, trade, settle, refuse |
| Fault injection | <!--f:tests-fault-->51<!--/f--> | the transaction engine at every crash point and RPC fault |
| Live chain | <!--f:tests-live-->84<!--/f--> | reads from HSK Chain itself, checked against the chain's own views |
| **Total** | **<!--f:tests-total-->1,934<!--/f-->** | |

A fork test is one that starts a local fork of HSK Chain, and a live test one that reads the real chain or the
exchanges; the test session refuses either without its marker, so the kinds are what the tests do.

## Credits

Daruma is built on work by others, used with permission:

- Repository tooling, the claims checker's framework and the CI workflow are adapted from Lingxi.
- OpenZeppelin Contracts, MIT licence, pinned as a submodule at its release
  <!--f:openzeppelin-version-->5.4.0<!--/f-->.
- forge-std, the Foundry test library, MIT or Apache-2.0 licence, pinned as a submodule.
- Uniswap v4-core, pinned as a submodule at its release <!--f:v4core-version-->4.0.0<!--/f-->: only its `TickMath` and
  `FullMath` libraries (and the two helpers they import), which carry the MIT licence, are used, for the price
  arithmetic in the vault.
- Uniswap's v3-sdk (MIT licence): its swap math is ported to Python in the core, so an arbitrage can be sized against
  HSKSwap's pools exactly; checked to the unit against HSKSwap's own quoter. Uniswap V2's and WoofSwap's output
  formulas are rewritten in Python from their contracts.
- HSKSwap's official SDK packages, used unmodified as dependencies of the gateway: `@hskswap/sdk-core` (MIT) and
  `@hskswap/smart-order-router` (GPL), the second opinion on every quote.
- The protections (cooldown, stop-loss guard, maximum drawdown and low-profit locks) are ported from freqtrade (GPL
  licence), with its test scenarios.
- The app's event stream follows Vibe-Trading's event bus and its client hook (MIT licence), rebuilt with sequence
  numbers; the committed limits collapsing to one line follows its mandate proposal card.
- The gateway's HTTP layer follows patterns from Hummingbot Gateway (Apache-2.0 licence): Fastify routes with TypeBox
  schemas, a retrying RPC proxy and a fixed set of error codes. It is built on viem (MIT licence). The desk's arbitrage
  status follows Hummingbot's.
- Charts in the chat are always built by the server from real data, the rule QuantDinger (Apache-2.0 licence) keeps for
  its chat.
- The activity trace, the desk's layout and the status banners follow nofx (AGPL licence): a plain name per step with
  its state and time, a header of figures with gauges, one banner at a time by priority.
- From the author's own earlier projects:
  - ARGUS: the order states with an unknown state that is never final, the fill confirmed from two records, the order
    book's depth classes, the executable-arbitrage walk, and the chat's grounding of each number to its source.
  - Governor: the narration screen's six refusals and the in-browser verifier of a signed record.
  - The sentiment-trading agent: the kernel's structure (every gate ruled, the smallest ceiling bound), the canonical
    hashing, the decision card behind the chat's "why" answer, and the twin with its baselines.
  - Horos: the append-only hash-chained ledger and anchoring its head on chain.
  - Kairos: two production defects, kept as regression tests of the transaction engine.
  - Aletheia: the fork manager and the buy-then-sell token safety test.
  - PaperPit: the line-per-frame record and replay of the price recorder.
  - NightDesk: the spread watch's rows, each pool's gap beside its full cost and an action.
  - The author's trading research: the validation statistics (deflated Sharpe ratio, probability of backtest
    overfitting by CSCV, purged cross-validation and the hash-chained trial ledger) and the cost model, with their
    tests. Their tests compare against scikit-learn (BSD licence) and purgedcv (MIT) as independent oracles.
  - POD: limits written as sentences with the number in them, the three named presets, and the "your money stays
    yours" statements.

## Licence

MIT. See `LICENSE`.
