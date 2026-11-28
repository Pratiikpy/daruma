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
| status-honest | README | The contracts are deployed and source-verified on HSK Chain testnet only; nothing is on mainnet; the agent and the app are not finished; no result is listed. | auto:testnet-only |
| deployments-match | docs/DEPLOY.md | Every deployment recorded in `deployments/` is the compiled code at its addresses, wired as recorded, with its listed pools listed; testnet and mainnet run the same compiled code. | auto:deployments |
| testnet-addresses | README | The testnet vault, decision book and reference feed are at the addresses listed. | facts:testnet-vault |
