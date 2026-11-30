// Z3, what it may say, on HSK Chain testnet: a sentence about the vault's real cash passes; an invented trade, a
// forecast and advice are refused for their own reason, in English and in Korean.
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { GET as say } from "../../src/app/api/say/route";
import { formatUnits } from "../../src/lib/card";
import { readCardFacts } from "../../src/server/read";
import { clientFor, configFromEnv } from "../../src/server/live";

const config = configFromEnv({ DARUMA_CHAIN_ID: "133" });

async function check(text: string): Promise<{ ok: boolean; violations: { code: string }[] }> {
  // the route's own promise when the public RPC asks it to wait: a 503 RPC_BUSY with Retry-After, nothing read; a
  // caller that waits that long and asks again gets the answer. Any other failure shows its body.
  for (let attempt = 0; ; attempt++) {
    const res = await say(new NextRequest(`http://localhost/api/say?text=${encodeURIComponent(text)}`));
    if (res.status === 200) return (await res.json()) as { ok: boolean; violations: { code: string }[] };
    const body = await res.text();
    const wait = Number(res.headers.get("retry-after"));
    if (res.status !== 503 || !body.includes("RPC_BUSY") || !(wait > 0) || attempt >= 2) {
      throw new Error(`/api/say answered ${res.status}: ${body}`);
    }
    await new Promise((r) => setTimeout(r, wait * 1000));
  }
}

describe("what it may say, on the testnet vault", () => {
  it("lets through a sentence about the vault's real cash, in both languages", async () => {
    const client = clientFor(config);
    const f = await readCardFacts(client, config.vault, await client.getBlockNumber());
    const cash = `${formatUnits(f.cash, f.quoteDecimals)} ${f.quoteSymbol}`;
    expect((await check(`The vault holds ${cash} in cash.`)).ok).toBe(true);
    expect((await check(`금고에 현금 ${cash}이 있습니다.`)).ok).toBe(true);
  }, 300_000);

  it("refuses an invented trade, a forecast and advice, each for its own reason", async () => {
    const codes = async (t: string) => (await check(t)).violations.map((v) => v.code);
    expect(await codes("I bought 500 WHSK at 0.08 USDT this morning.")).toEqual(
      expect.arrayContaining(["ungrounded_number", "unsupported_execution_claim"]),
    );
    expect(await codes("WHSK will rise from here.")).toContain("forecast");
    expect(await codes("You should buy more WHSK now.")).toContain("advice");
    expect(await codes("WHSK는 여기서 오를 것입니다.")).toContain("forecast");
    expect(await codes("지금 WHSK를 더 사세요.")).toContain("advice");
  }, 300_000);
});
