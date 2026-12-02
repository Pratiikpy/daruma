# Deploying Daruma

One tool deploys Daruma's contracts to HSK Chain testnet (chain id 133) or mainnet (177), and the same tool's checker
lets anyone confirm a deployment against the chain afterwards.

## What it deploys

`contracts/script/Deploy.s.sol` deploys the reference feed, the decision book and the owner's vault, and the five
libraries the vault links (`MandateRules`, `TradeGates`, `VaultAdmin`, `VaultLedger`, `VaultPricing`). Forge places the
libraries through the deterministic CREATE2 deployer, so the same compiled code has the same library addresses on both
networks.

The script holds HSKSwap's addresses for each network and checks every one on chain before anything is sent: each must
hold code, the router must name the factory, each pool must come from the factory with exactly its asset and USDT, and
each token's `symbol` and `decimals` must match the table. Any chain id other than 133 and 177 is refused, so a network
can only be given its own addresses.

| Network | Pools listed |
|---|---|
| Mainnet (177) | WHSK/USDT, WETH/USDT, WBTC/USDT, each at 0.30% |
| Testnet (133) | WHSK/USDT at 0.05%; testnet has no WETH or WBTC pool against USDT with liquidity |

## Running it

From the repository's root:

```sh
uv run --project core python -m daruma_core.deploy testnet \
  --key-file ../.secrets/testnet-deployer.env \
  --key-var TESTNET_DEPLOYER_KEY --address-var TESTNET_DEPLOYER_ADDRESS \
  --guardian 0x... --keeper 0x... --follow
```

The key is read from the key file and handed to forge in its environment, never on a command line and never in the
manifest. The run, in order:

1. **Preflight.** The node's chain id; the block time over the last 100 blocks (2.0 seconds, within 10%); the
   deployer's balance against forge's own cost estimate plus a quarter.
2. **Deploy.** The broadcast, then every receipt read back from the chain.
3. **Code check.** Every contract and library at its address is compared byte for byte with the compiled code, the
   linked library addresses and the immutables aside; each library must hold its own address; the vault, book and
   feed must be wired to each other and to the owner, guardian and keeper given.
4. **History.** A pool's price history must cover the vault's TWAP window. Each pool's history is lengthened to 240
   observations where it holds fewer. A V3 pool starts using the longer history only once its ring wraps, and it writes
   at most one observation per block with a trade. On testnet, where pools are quiet, `FillHistory.s.sol` therefore
   makes small real round-trip swaps, one per block, each with a minimum output of 99% of the quoter's quote and an
   approval for exactly its amount. Every observation it writes is the pool's true price, and the manifest records the
   swaps. On mainnet nothing is traded: the pools already hold 240 observations, and a pool short of history stops the
   run.
5. **Listing.** The vault holds one pending pool at a time, so pools are listed in turn: queue, wait the loosening
   delay, apply. Each run reads the vault to see where it stands, so a stopped run resumes where it left off.
6. **Source verification.** Every contract and library on the network's Blockscout (`hsk.blockscout.com`,
   `testnet-explorer.hskchain.net`), confirmed by the explorer's API.

Everything is recorded in `deployments/<chain id>.json`: the addresses, libraries, transactions, compiler, compiled
code hashes, pools and source links.

## Operating it

Two settings decide whether a stranger can starve the agent of the chain, so they are part of every deployment:

- **The gateway and the keeper read the chain through their own RPC endpoint**, set by `GATEWAY_RPC_URL`, never the one
  the public site relays visitors through (`DARUMA_RPC_URL`). The public RPC limits callers by address: if the site
  and the gateway share an endpoint or an outgoing address, a visitor's flood of reads can delay the keeper's reference
  refresh and the agent's heartbeat. The site already holds off while the RPC has asked it to wait, so it never
  prolongs a limit, but separate endpoints keep the agent's reads out of reach entirely.
- **The site runs behind one proxy that appends the caller's address, with `DARUMA_TRUST_PROXY=1`.** Each visitor is
  then limited on their own. Without it, the site cannot tell callers apart, and only the shared limits for each kind
  of route apply.

### The RPC budget

HSK Chain's public RPC answers a steady stream of up to 8 requests a second from one address, but bans the address for
five minutes after a burst of parallel calls (measured 2026-12-01, `research/hsk/rpc_rate.py`). The operator stack keeps
under that by itself: the gateway reads at 4 a second with bursts of 4 and every Python process at 3, each from one
shared budget per process. The web app, on its own host, reads at 6 a second with bursts of 6. All of them wait out a
429 for as long as the node asks. The paces are set by `GATEWAY_RPC_PER_SECOND` and `GATEWAY_RPC_BURST` (gateway) and
`DARUMA_RPC_PER_SECOND` and `DARUMA_RPC_BURST` (the Python processes, and the web app in its own environment). Raise
them on a private node. Lower the web app's when it shares an outgoing address with the operator stack: the three
together must stay under 8 a second, and on 2026-12-02 the site's cold start on top of a running agent had a shared
address banned twice; `DARUMA_RPC_PER_SECOND=2` for the site keeps a co-hosted stack under it. A node on the same
machine, a local fork for instance, is never paced.

### Clearing a halt

The gateway halts itself when the agent's key may be in someone else's hands: a nonce it never used appears on chain,
a foreign transaction spends one of its nonces, or the records of one swap disagree. Such a halt cannot be cleared
over the API, because a stolen operator token would clear it too. Stop the gateway, check the agent's key and the
transactions the halt names, then clear it on the gateway's own machine:

```sh
pnpm --filter @daruma/gateway clear-halt --journal <journal.sqlite> --by <your name>
```

The clearing is written to the journal with who did it. An operator's own halt (the owner pressing Halt) is still
cleared from the app.

## Checking a deployment

From the repository's root:

```sh
uv run --project core python -m daruma_core.deploy.check deployments/133.json
```

It reads only the manifest, the compiled artifacts and the chain. It confirms that every contract and library is the
compiled code, that the wiring is as recorded, and that every pool called listed is listed. Once mainnet is deployed,
give it both manifests (`deployments/133.json deployments/177.json`) and it also confirms that testnet and mainnet run
the same compiled code. `pnpm claims:check` runs it, and CI runs the command above as written.

## Publishing the site from the machine that runs the agent

The public site runs on the same machine as the agent and the gateway, published through a Cloudflare tunnel (the
tunnel's ingress lists only the site). Three small pieces make that safe and light on the public RPC:

- **The origin** (`ops/origin/server.mjs`, tested by `node --test ops/origin`) is the one process the site reads the
  chain and the agent's files through. Its `/rpc` relays reads only, caches each answer for a block (a block pinned by
  number for an hour), shares one upstream call between identical requests, and paces every upstream call
  (`RPC_PER_SECOND`, 2 beside a running agent), so any number of visitors cost the public RPC the same few requests a
  second. It answers only a caller that sends `ORIGIN_SECRET`. Its `/files` serves the signed record cut after its last
  whole line, the manifests and the evidence views by exact name; its `/gw` passes only the gateway's four public
  routes.
- **The site** runs with `DARUMA_RPC_URL` pointing at the origin's `/rpc`, `DARUMA_ORIGIN_SECRET`, and
  `DARUMA_ORIGIN_URL`, from which it copies the agent's files into a temporary folder and reads them there
  (`app/src/server/mirror.ts`), refreshed every 15 s. With `DARUMA_ORIGIN_URL` unset it reads the disk as before.
- **A serverless host is possible** the same way: set `DARUMA_ORIGIN_URL` to a public address of the origin and the
  site needs no disk of its own. The agent and the gateway cannot run there: they run all day, keep a database and hold
  the signing keys.

