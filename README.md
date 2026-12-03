<p align="center">
  <img src="docs/media/logo.png" width="112" alt="Daruma, a red daruma doll face with one eye painted">
</p>

<h1 align="center">Daruma</h1>

<p align="center">
  <b>A trading agent for HSKSwap that stays inside your limits and proves every step.</b><br>
  You set its limits in plain words, English or Korean. It commits each decision on HSK Chain before it acts,<br>
  and anyone can check what it did and what it refused.
</p>

<p align="center">
  <img alt="Licence: MIT" src="https://img.shields.io/badge/licence-MIT-blue">
  <img alt="HSK Chain testnet 133" src="https://img.shields.io/badge/HSK%20Chain-testnet%20133-C8372D">
  <img alt="Track 1: AI Agent Trading" src="https://img.shields.io/badge/Track%201-AI%20Agent%20Trading-1F2A44">
  <img alt="Interface languages" src="https://img.shields.io/badge/UI-English%20%2B%20%ED%95%9C%EA%B5%AD%EC%96%B4-2E7D32">
</p>

<p align="center">
  <a href="https://daruma.knole.me"><b>Live app</b></a> ·
  <a href="https://youtu.be/Uoy3unSMALo"><b>Demo video</b></a> ·
  <a href="https://daruma.knole.me/proof"><b>Try to break it</b></a> ·
  <a href="https://congruous-neighbor-289.notion.site/Daruma-A-trading-agent-that-stays-inside-your-limits-and-proves-every-step-42adfbac05cc81189ba5c1a086219ee4"><b>Full write-up</b></a> ·
  <a href="README.ko.md">한국어</a>
</p>

<p align="center">
  <a href="https://youtu.be/Uoy3unSMALo"><img src="docs/media/cover.png" width="880" alt="Daruma launch film"></a>
</p>

> **HSK Chain Horizon Hackathon, Seoul · the AI Agent Trading track.** Runs on HSK Chain testnet with test funds. Nothing here is financial advice.

A daruma doll gets one eye painted when a goal is set and the other when it is met. Daruma works the same way: each
decision is committed on chain before the trade, with odds the agent measures from the pool's own history, then
revealed and settled against what actually happened. Decisions it refuses are committed and settled too, so its record shows what it chose
not to do as well as what it did.

## Daruma in plain words

**The problem.** You want a program to trade for you, but you do not want to hand it your keys. Most trading bots ask you
to trust them. If one goes wrong, your money goes with it, and you find out afterwards.

**What Daruma does differently.**

- **Your money stays in your own safe, not with the bot.** The safe (we call it a vault) is a small program on the
  blockchain that only you own. The bot can ask it to make a trade, but the safe checks every request against your
  rules. Even if the bot is hacked or misbehaves, it cannot take your money out.
- **You write the rules like a text message.** "Never put more than twelve dollars in one trade." "Be more careful."
  "Stop trading Bitcoin." It works in English and Korean. Nothing changes until you approve it with your wallet.
- **It writes down what it is about to do before it does it.** The note goes somewhere nobody can edit, and afterwards
  the result is checked against what it said. When it decides not to trade, that is written down too.
- **You can check all of it yourself.** No sign-up and no wallet. One button tries eleven ways to rob the safe, and you
  watch it refuse them. Another recomputes the whole record in your browser, and if you change a single letter it
  tells you exactly where.

**What using it looks like.**

1. Open the chat and say your limits in your own words. Approve them with your wallet.
2. The agent watches the market on HSKSwap and trades, or sits out, inside those limits.
3. Ask it anything, for example "Why didn't you trade?". It answers from its own written record and shows where each
   line came from.
4. Pause or stop it whenever you like.

**The honest part.** Daruma runs on a test network with test money today. It does not promise profit: on this exchange the
one strategy we tested loses money, so the agent refuses to trade it and says so. What Daruma offers is safety and proof,
not returns.

| Word we use | What it means |
|---|---|
| Vault | Your own safe on the blockchain. Only you can take money out. |
| Limits | The rules you set: how much per trade, how often, how careful. |
| Committed | Written down on the blockchain before acting, so it cannot be changed later. |
| Settled | Checked afterwards against what really happened. |
| Testnet | A practice copy of the blockchain that uses test money. |

## See it

<table>
  <tr>
    <td width="50%" valign="top"><img src="docs/media/limits-korean.jpg" alt="Limits in your own words"><br><sub><b>Limits in your own words</b><br>Set in Korean, applied only by your wallet's signature</sub></td>
    <td width="50%" valign="top"><img src="docs/media/rule-cost.jpg" alt="Every fill, itemised"><br><sub><b>Every fill, itemised</b><br>Fees, price impact and gas, judged against the vault's reference price</sub></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="docs/media/ask.jpg" alt="Ask it why"><br><sub><b>Ask it why</b><br>Answered from the signed record; every line names its entry</sub></td>
    <td width="50%" valign="top"><img src="docs/media/decision-refusal.jpg" alt="A refusal, committed before and settled after"><br><sub><b>A refusal, committed before and settled after</b><br>The stated odds, the gates that fired, and the settlement</sub></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="docs/media/attack.jpg" alt="Try to break it"><br><sub><b>Try to break it</b><br>Eleven real attacks on the live vault; ten refused with the contract's own reason</sub></td>
    <td width="50%" valign="top"><img src="docs/media/verify-tamper.jpg" alt="Verify the record in your browser"><br><sub><b>Verify the record in your browser</b><br>Change one byte and the chain breaks at that exact entry</sub></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="docs/media/desk.jpg" alt="The desk"><br><sub><b>The desk</b><br>Equity, positions, risk, protections in force and a spread watch</sub></td>
    <td width="50%" valign="top"><img src="docs/media/landing.jpg" alt="The vault, live"><br><sub><b>The vault, live</b><br>Read from HSK Chain every block; no wallet needed to look</sub></td>
  </tr>
</table>

## Try it in three minutes

No install and no wallet are needed to look. Everything below is on the live site.

| | | |
|---|---|---|
| **Ask it why** | **Try to break it** | **Verify the record** |
| In the [chat](https://daruma.knole.me/chat) ask *"Why didn't you trade?"* and open the record entry each line cites. | On the [proof page](https://daruma.knole.me/proof) press *Run all eleven*: one honest trade passes, ten attacks are refused. | On the same page press *Verify in my browser*, then *Tamper a byte* and watch it fail at that entry. |

## What the AI Agent Trading track asks, and where Daruma answers

| The brief asks for | Daruma | See |
|---|---|---|
| Trades autonomously on HSKSwap | An agent loop runs unattended. Every swap goes through the vault, which writes the only router call, using HSKSwap's own SDK and SwapRouter02. It also fills your standing orders. | [Desk](https://daruma.knole.me/desk) |
| Monitors markets, analyses on-chain data | The pool, its average and a world price fused from several exchanges (APRO as a second check), all at one block; a spread watch beside each pool with its full round-trip cost. | [What it found](#what-it-found) |
| Identifies signals | Every idea is registered before it is tested and killed in public if it fails; the one directional idea tested lost money, so the agent does not trade it. | [What it found](#what-it-found) |
| Spots arbitrage and spread gaps | A fork-tested single-transaction arbitrage executor that reverts unless profitable, and a gate that refuses any arbitrage whose fee exceeds its profit. | [What it found](#what-it-found) |
| Strict risk control and stop-loss | Kernel gates, then the vault again on chain; stop-loss, trailing stop and take-profit anyone can trigger; a daily loss limit; a dead-man rule. | [Proof](https://daruma.knole.me/proof) |
| Chat with positions and profit and loss live | Chat, live card and desk read from the chain every block; every figure names its source. | [Chat](https://daruma.knole.me/chat) |
| Adjust size, frequency, risk and assets by conversation | Limits and standing orders in words, applied only by your wallet's signature. | [Limits](https://daruma.knole.me/limits) |

## What it does, in detail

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
- **The vault's own source is not verified on the explorer yet,** and nothing runs on mainnet yet.

## How it fits together

```mermaid
flowchart LR
    U["You: words in the chat, a wallet signature"] --> C["Chat drafts a proposal card"]
    C --> V["Your vault on HSK Chain"]
    A["Agent loop: read, rule, commit, trade, reveal, settle"] --> K["Kernel gates and simulation"]
    K --> B["Decision book: committed before the trade"]
    K --> V
    V --> R["HSKSwap router: the vault writes the only call"]
    V --> G["Vault checks your limits again"]
    A --> L["Signed, hash-chained record"]
    L --> P["Proof page: verified in your browser"]
```

## How one trade happens

1. **Read.** The agent reads the pool, the world price from several exchanges, the vault and its limits, all at one
   block.
2. **Rule.** The kernel's gates rule on the trade: freshness, size, price, the day's losses, frequency, cost and the
   agent's own record. The trade is simulated before it is sent. Every gate's verdict goes into a signed record.
3. **Commit.** The decision is committed on chain before the trade, and the vault accepts only the trade it committed
   to.
4. **Check again.** The vault checks your limits once more on chain and reverts anything outside them. Then the
   decision is revealed, and later settled against the price that followed.

## For engineers: under the hood

The parts that make the claims above hold. Each is wired into the running product and covered by tests.

- **Strategy ideas are tested the hard way.** Every idea goes through a registry that writes each variant it tries into a hash-chained trial ledger before its result is known, so the number of tries cannot be undercounted. Results are judged with the Deflated Sharpe Ratio (the best Sharpe of a search, discounted for the size of the search), the Probability of Backtest Overfitting (combinatorially symmetric cross-validation) and purged, embargoed cross-validation for overlapping labels. This is why the one directional idea we tested is dropped instead of shipped.
- **Costs decide before edges do.** A round-trip cost model adds fee, spread, price impact, timing and funding into the net edge, the break-even and the hit rate a trade needs. Execution is then measured against the decision price and the arrival price, live against what the backtest assumed.
- **A token must pass a buy-and-sell test on a fork first.** Before the vault trades an asset, the gateway buys, transfers and sells it on a local fork of the chain at several sizes, from fresh addresses and from the vault's own address, with an hour held between buy and sell. Anything a plain token does not do refuses it, and a test that cannot finish counts as inconclusive, never as a pass.
- **The transaction engine survives crashes.** Every transaction moves through a fixed list of states, each recorded before the next step. A broadcast transaction is never called failed until its nonce is settled, and an unknown state is never final. The fault tests inject crashes and RPC faults at every step.
- **Off-chain brakes beside the on-chain one.** Four protections (cooldown, stop-loss guard, maximum drawdown and low-profit locks) read closed trades rebuilt from the chain's events, lock new entries with a stated reason, and lift on their own. The vault's own loss ladder is shown beside them.
- **A keeper that can only help.** A third key, separate from the agent's and the owner's, writes the world price into the feed, settles decisions at their horizons, rolls the vault's day, and closes a position whose exit rule has fired when the agent has not acted. It can only make calls the contracts allow, and nothing it does can move funds anywhere but back into the vault.
- **The chat cannot invent a number.** Every figure in a reply must come from a value that turn's tools read, to the precision written, with its unit, in English and Korean. A near miss is reported and never accepted. A narration screen refuses six things before you see them: a figure nothing vouches for, a claim of execution no confirmed fill supports, false certainty over a trade that is sent but not confirmed, a forecast, advice, and a refusal left unmentioned.
- **A live stream that never silently skips.** The app's events carry sequence numbers. A client that reconnects receives everything it missed, in order, or is told to start over when the gap is too large.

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
| Unit | <!--f:tests-unit-->1,892<!--/f--> | the kernel, the planner, the ledger, the chat's checks, the screens' logic |
| Property | <!--f:tests-property-->9<!--/f--> | fuzzed contract calls and generated inputs for the price fusion |
| Invariant | <!--f:tests-invariant-->4<!--/f--> | the vault's rules under random sequences of calls, on a fork |
| Fork | <!--f:tests-fork-->180<!--/f--> | the whole path on local forks of HSK Chain: deploy, trade, settle, refuse |
| Fault injection | <!--f:tests-fault-->57<!--/f--> | the transaction engine at every crash point and RPC fault |
| Live chain | <!--f:tests-live-->85<!--/f--> | reads from HSK Chain itself, checked against the chain's own views |
| **Total** | **<!--f:tests-total-->2,227<!--/f-->** | |

A fork test is one that starts a local fork of HSK Chain, and a live test one that reads the real chain or the
exchanges; the test session refuses either without its marker, so the kinds are what the tests do.

## Built with

- **HSK Chain and HSKSwap:** SwapRouter02, QuoterV2 and the concentrated-liquidity pools; HSKSwap's official SDK packages `@hskswap/sdk-core` (MIT) and `@hskswap/smart-order-router`, used unmodified as dependencies of the gateway; APRO's price feed, read as a second check.
- **Contracts:** Solidity with Foundry. OpenZeppelin Contracts (MIT), pinned as a submodule at <!--f:openzeppelin-version-->5.4.0<!--/f-->; forge-std (MIT or Apache-2.0); Uniswap v4-core's `TickMath` and `FullMath` (MIT), pinned at <!--f:v4core-version-->4.0.0<!--/f-->, for the vault's price arithmetic.
- **Pool maths:** Uniswap V3's swap maths (MIT) reimplemented in Python so an arbitrage can be sized against HSKSwap's pools exactly, checked to the unit against HSKSwap's own quoter.
- **Agent core:** Python with uv. **Gateway:** TypeScript with Fastify and viem. **App:** Next.js, Playwright and Vitest.

## Licence

MIT. See `LICENSE`.
