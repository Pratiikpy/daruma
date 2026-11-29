/**
 * The live service: one per server process. It watches HSK Chain for new blocks, reads the vault's card at each one
 * (all reads pinned to that block, batched through Multicall3), and publishes it on the event bus, so every open page
 * updates within one block and a page that reconnects catches up from its last sequence number.
 */
import "server-only";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, defineChain, getAddress, http, type Address, type PublicClient } from "viem";
import { buildCard, type LiveCard } from "../lib/card";
import { EventBus } from "./bus";
import { readCardFacts } from "./read";

const RPC: Readonly<Record<number, string>> = { 133: "https://testnet.hsk.xyz", 177: "https://mainnet.hsk.xyz" };
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;
const POLL_MS = 1_000;

export interface LiveConfig {
  readonly chainId: number;
  readonly rpcUrl: string;
  readonly vault: Address;
}

/** From the environment, or the deployment file of the chain named there. */
export function configFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): LiveConfig {
  const chainId = Number(env.DARUMA_CHAIN_ID ?? "133");
  const rpcUrl = env.DARUMA_RPC_URL ?? RPC[chainId];
  if (!rpcUrl) throw new Error(`no RPC known for chain ${chainId}: set DARUMA_RPC_URL`);
  let vault = env.DARUMA_VAULT;
  if (!vault) {
    const file = join(process.cwd(), "..", "deployments", `${chainId}.json`);
    vault = (JSON.parse(readFileSync(file, "utf8")) as { contracts: { vault: string } }).contracts.vault;
  }
  return { chainId, rpcUrl, vault: getAddress(vault) };
}

export function clientFor(c: LiveConfig): PublicClient {
  const chain = defineChain({
    id: c.chainId,
    name: `HSK Chain ${c.chainId}`,
    nativeCurrency: { name: "HSK", symbol: "HSK", decimals: 18 },
    rpcUrls: { default: { http: [c.rpcUrl] } },
    contracts: { multicall3: { address: MULTICALL3 } },
  });
  return createPublicClient({
    chain,
    batch: { multicall: { wait: 16 } },
    transport: http(c.rpcUrl, { retryCount: 4, retryDelay: 1_000, timeout: 15_000 }),
  }) as PublicClient;
}

export class Live {
  readonly bus = new EventBus();
  private last: bigint = -1n;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  card: LiveCard | undefined;
  error: string | undefined;

  constructor(
    readonly config: LiveConfig,
    private readonly client: PublicClient = clientFor(config),
  ) {}

  /** Read the card at one block and publish it if the block is new. Exposed for tests. */
  async tick(): Promise<LiveCard | undefined> {
    const head = await this.client.getBlockNumber();
    if (head === this.last) return this.card;
    const card = buildCard(await readCardFacts(this.client, this.config.vault, head));
    this.last = head;
    this.card = card;
    this.error = undefined;
    this.bus.publish("card", card);
    return card;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = async (): Promise<void> => {
      try {
        await this.tick();
      } catch (e) {
        const message = e instanceof Error ? e.message.split("\n")[0] : String(e);
        if (message !== this.error) this.bus.publish("card.error", { message, lastGood: this.card?.block ?? null });
        this.error = message;
      }
      if (this.running) this.timer = setTimeout(() => void loop(), POLL_MS);
    };
    void loop();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
  }
}

/** The process's one live service, kept across module reloads in development. */
export function live(): Live {
  const g = globalThis as unknown as { __darumaLive?: Live };
  if (!g.__darumaLive) {
    g.__darumaLive = new Live(configFromEnv());
    g.__darumaLive.start();
  }
  return g.__darumaLive;
}
