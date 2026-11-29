// PRD C3, C4 against HSK Chain testnet, through the ask route itself: each kind of question answered from one block, every
// line tagged, a receipt, nothing replaced, and the figures written equal to the vault's own views at that block.
import { NextRequest } from "next/server";
import { erc20Abi } from "viem";
import { describe, expect, it } from "vitest";
import { mandateVaultAbi } from "@daruma/abi";
import { GET as ask } from "../../src/app/api/ask/route";
import { formatUnits } from "../../src/lib/card";
import { clientFor, configFromEnv } from "../../src/server/live";

const config = configFromEnv({ DARUMA_CHAIN_ID: "133" });
const client = clientFor(config);

interface Reply {
  kind: string;
  block: string;
  replaced: boolean;
  violations: unknown[];
  lines: { text: { en: string; ko: string }; tag: { kind: string; block?: string } }[];
  receipt: { id: string }[];
}

async function question(q: string): Promise<Reply> {
  const res = await ask(new NextRequest(`http://127.0.0.1/api/ask?q=${encodeURIComponent(q)}`));
  expect(res.status, q).toBe(200);
  return (await res.json()) as Reply;
}

describe("the ask route on the testnet vault", () => {
  it.each([
    ["what am I holding", "positions"],
    ["how am I doing", "pnl"],
    ["what are my limits", "limits"],
    ["is WHSK cheap here", "market"],
    ["status", "status"],
    ["what did you do today", "activity"],
    ["뭘 갖고 있어?", "positions"],
    ["한도 알려줘", "limits"],
  ])(
    "%s",
    async (q, kind) => {
      const r = await question(q);
      expect(r.kind).toBe(kind);
      expect(r.violations).toEqual([]);
      expect(r.replaced).toBe(false);
      expect(r.receipt.length).toBeGreaterThan(0);
      for (const l of r.lines) expect(l.tag.kind).toMatch(/^(live|computed|record|rule|missing)$/);
    },
    180_000,
  );

  it("writes the vault's cash and its largest trade exactly as the chain holds them at the answer's block", async () => {
    const r = await question("what am I holding");
    const blockNumber = BigInt(r.block);
    const quote = await client.readContract({
      address: config.vault,
      abi: mandateVaultAbi,
      functionName: "QUOTE",
      blockNumber,
    });
    const [cash, decimals] = await Promise.all([
      client.readContract({
        address: quote,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [config.vault],
        blockNumber,
      }),
      client.readContract({ address: quote, abi: erc20Abi, functionName: "decimals", blockNumber }),
    ]);
    expect(r.lines[0]?.text.en).toBe(`Cash: ${formatUnits(cash, decimals)} USDT.`);
    expect(r.lines[0]?.tag).toEqual({ kind: "live", block: r.block });
    const limits = await question("what are my limits");
    const m = await client.readContract({
      address: config.vault,
      abi: mandateVaultAbi,
      functionName: "currentMandate",
      blockNumber: BigInt(limits.block),
    });
    const whole = m.maxTradeQuote / 10n ** BigInt(decimals);
    expect(limits.lines[0]?.text.en).toMatch(new RegExp(`^Largest trade: ${whole}(\\.\\d+)? USDT\\.$`));
  }, 180_000);

  it("says what it could not read in the activity window rather than calling it nothing", async () => {
    const r = await question("what did you do today");
    // no record directory is configured in this test, so refusals cannot be known and the reply must say so
    expect(r.lines.some((l) => l.tag.kind === "missing" && /signed record/.test(l.text.en))).toBe(true);
  }, 180_000);

  it("why, on the testnet vault: says it cannot name a gate without the record, and reads trades from the chain", async () => {
    const refused = await question("why didn't you trade");
    expect(refused.kind).toBe("why");
    expect(refused.lines.map((l) => l.tag.kind)).toEqual(["missing"]);
    const traded = await question("why did you buy");
    expect(traded.replaced).toBe(false);
    // the testnet vault has not traded (B8 waits on testnet HSK): the reply says what the chain shows
    expect(traded.lines[0]?.text.en).toBe("The chain shows no trade by the vault in the last day.");
    expect(traded.lines[0]?.tag.kind).toBe("live");
  }, 180_000);

  it("charts equity and the pool's price over the last day from readings at past blocks, each one the chain's", async () => {
    const res = await ask(new NextRequest(`http://127.0.0.1/api/ask?q=${encodeURIComponent("chart my equity")}`));
    const r = (await res.json()) as Reply & {
      chart: { series: { points: { block: string; value: number }[] }[] } | null;
    };
    expect(r.kind).toBe("chart");
    expect(r.replaced).toBe(false);
    const points = r.chart?.series[0]?.points ?? [];
    // the testnet vault was deployed at block 36,346,332 (deployments/133.json), less than a day ago: the readings
    // before it are left out, never filled in
    expect(points.length).toBeGreaterThanOrEqual(2);
    expect(points.length).toBeLessThanOrEqual(24);
    for (const pt of points) expect(BigInt(pt.block)).toBeGreaterThanOrEqual(36_346_332n);
    // one reading, recomputed from the vault's own balance at its block (no position is open on testnet)
    const p = points[Math.floor(points.length / 2)];
    if (p === undefined) throw new Error("no middle reading");
    const blockNumber = BigInt(p.block);
    const quote = await client.readContract({
      address: config.vault,
      abi: mandateVaultAbi,
      functionName: "QUOTE",
      blockNumber,
    });
    const [cash, decimals] = await Promise.all([
      client.readContract({
        address: quote,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [config.vault],
        blockNumber,
      }),
      client.readContract({ address: quote, abi: erc20Abi, functionName: "decimals", blockNumber }),
    ]);
    expect(p.value).toBe(Number(formatUnits(cash, decimals).replace(/,/g, "")));
    const price = await ask(new NextRequest(`http://127.0.0.1/api/ask?q=${encodeURIComponent("WHSK 가격 그래프")}`));
    const pr = (await price.json()) as Reply & { chart: { series: unknown[] } | null };
    expect(pr.kind).toBe("chart");
    expect(pr.chart?.series.length).toBeGreaterThanOrEqual(1);
    expect(pr.replaced).toBe(false);
  }, 300_000);
});
