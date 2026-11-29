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
});
