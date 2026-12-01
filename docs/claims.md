# Claims

Every factual sentence Daruma publishes, where it appears, and how it is checked. `scripts/claims-check.mts` reads this
table, refuses a row without a check, runs every check, and refuses any number in the READMEs that is not a checked
fact. `pnpm claims:check` runs it. A sentence that changes changes here first.

Kinds of check:

- `auto:<name>`: a check in `scripts/claims-check.mts`, run against HSK Chain mainnet and testnet.
- `test:<path>`: a test in the repository's suites, run by the checker: a vitest file in its package, a Foundry test
  by its path, a pytest file in the Python core.
- `facts:<name>`: a number in the README, recomputed from its source by `scripts/claims-check.mts`.
- `manual: …`: how it was checked by hand, with the evidence.

| Id | Where | Claim | Check |
|---|---|---|---|
| chain-ids | README | Daruma runs on HSK Chain mainnet, chain id 177, and is tested on its testnet, chain id 133. | facts:chain-mainnet |
| hskswap-official | README | Swaps go through HSKSwap's own SwapRouter02, the one its official SDK names, on both networks. | auto:hskswap-wiring |
| claims-guard | README | Every number in this README is recomputed from its source by a script, and the check fails on any number it cannot recompute. | test:scripts/readmeFacts.test.mts |
| status-honest | README | The contracts are deployed and source-verified on HSK Chain testnet; nothing is deployed on mainnet yet. | auto:testnet-only |
| testnet-decisions | README | The testnet vault has committed the number of decisions stated, read from the decision book's own count. | facts:testnet-decisions |
| agent-powers | README | The agent's key can swap only through the vault's checks, tighten a limit, stop new buying and send its heartbeat; it cannot withdraw, loosen a limit, add a pool or change who owns the vault. | test:contracts/test/MandateVault.fork.t.sol |
| limits-in-words | README | The chat drafts a proposal card that neither the language model nor the agent can sign; a tighter limit applies when the owner signs it, a looser one waits for the vault's delay and can be cancelled until then. | test:app/test/unit/proposal.test.ts |
| loosening-waits | README | A looser limit waits in the vault for its fixed delay and can be cancelled meanwhile; a tighter one applies at once. | test:contracts/test/MandateVault.fork.t.sol |
| commit-first | README | Each decision is committed on chain before the trade, the vault accepts only the trade committed to, and the decision is revealed and then settled against the price that followed; refusals are committed and settled too. | test:contracts/test/DecisionBook.fork.t.sol |
| vault-rechecks | README | The vault refuses a swap outside the owner's limits, at a price too far from the world's, or after the agent has gone silent. | test:contracts/test/MandateVaultGates.fork.t.sol |
| proof-in-browser | README | The proof page recomputes the agent's signed record in the browser and needs no account or wallet to read. | test:app/test/unit/verify-browser.test.ts |
| proof-attacks | README | The proof page lets a visitor try the vault with real calls at the latest block. | test:app/test/unit/attacks.test.ts |
| twin-finding | README | On the recorded mainnet frames the HSK idea lost at every setting tried, with no limits and under the gates, the gates losing less; the ETH and BTC ideas never fired. | auto:twin-verdict |
| twin-figures | README | The twin's frames, hours, trades and losses are as stated, read from `evidence/view/twin.json`, which `pnpm commands:check` recomputes from the raw frames. | facts:twin-frames |
| twin-reproduce | README | The twin command recomputes the hypothesis test from the committed frames. | manual: run as written on the committed frames by `pnpm commands:check`, the "Published commands" step of CI, which fails if the recomputed twin differs from the published view |
| gas-cost | README | A decision's measured gas, the gas the kernel prices it at, its cost at mainnet's prices at the stated block and the smallest buy the kernel then allows are as stated: the core's `analysis gas-price` run again at that block over the cycle measured on a fork (`evidence/gas`). | facts:gas-cycle-measured |
| spread-stale | README | In the latest committed spread-watch frame every apparent gap came from a stale pool, and the agent traded none. | auto:spread-stale |
| arb-unpaid | README | The best executable arbitrage in that frame earned less than its gas, and the kernel refused it; the executor is built and fork-tested. | test:core/tests/test_arb_fork.py |
| trials-chained | README | The trial registry is hash-chained and each setting is recorded before its result. | test:core/tests/validation/test_trial_ledger.py |
| fix-median | README | Correction: dropping a source can widen the fused range under a median cut; the property test states what holds instead; the weight cap is solved by water filling. | test:core/tests/test_reference.py |
| fix-apro | README | Correction: APRO on HSK Chain publishes HSK, BTC and ETH against the dollar, and Daruma reads all three as a slow second check. | test:core/tests/test_world_pools.py |
| fix-gas-rounding | README | Correction: gas now rounds up, and the kernel refuses a trade whose gas it could not price. | test:core/tests/test_kernel_arb.py |
| fix-paper-gas | README | Correction: paper mode's fork starts at mainnet's base fee and is held there. | test:core/tests/test_paper_sync.py |
| paper-mode | README | Paper mode runs the whole product on a fork of mainnet, configured by the same tools as live, and every screen and API answer says it is paper. | test:app/test/unit/mode.test.ts |
| paper-same-config | README | Paper and live configurations differ only in the endpoint. | test:core/tests/test_paper_config.py |
| one-trade | README | The kernel rules on freshness, size, price, the day's losses, frequency, cost and the agent's record, simulates the trade before it is sent, and writes every gate's verdict into a signed record. | test:core/tests/test_spine_fork.py |
| no-spot-fallback | README | When Daruma's world price, a pool's average or a quote is missing, stale or down, it refuses the trade or marks the figure as not valued, and never takes the pool's spot price in its place; the core's tests fail on any price path that does, and on any new module that reads spot without a recorded verdict. | test:core/tests/test_no_spot_fallback.py |
| no-spot-fallback-app | README | The same holds in the app: a gas figure, a desk return and an exit floor that cannot be valued are null or the TWAP's floor, never spot or zero. | test:app/test/unit/no-spot-fallback.test.ts |
| no-spot-fallback-gateway | README | The same holds in the gateway: a quote is the quoter's simulation or an error, the router's absence is stated, and a pool with no price history has no average. | test:gateway/test/unit/no-spot-fallback.test.ts |
| tests-by-kind | README | The tests by kind are counted from each runner's own listing, one kind per test. | test:scripts/testCount.test.mts |
| tests-kinds-enforced | README | A test that starts a fork or reads a real network without its marker fails. | test:core/tests/test_kinds_guard.py |
| tests-counts | README | The count of tests of each kind is as stated. | facts:tests-total |
| credits | README | The credits name every source in the copy ledger that code, tests or design were taken from. | manual: checked line by line against research/COPY-LEDGER.md (outside the repository) on 2026-12-01, recorded in BUILD-STATUS item 60 |
| deployments-match | docs/DEPLOY.md | Every deployment recorded in `deployments/` is the compiled code at its addresses, wired as recorded, with its listed pools listed; testnet and mainnet run the same compiled code. | auto:deployments |
| testnet-addresses | README | The testnet vault, decision book and reference feed are at the addresses listed. | facts:testnet-vault |
