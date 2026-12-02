// What the owner reads when the wallet refuses (QA 2026-12-02): a decline, and a site the wallet has not authorised
// (EIP-1193 4100), each in plain words, wherever in the error chain the wallet's code sits.
import { describe, expect, it } from "vitest";
import { failure, userRejected } from "../../src/client/wallet";

const ctx = { quoteDecimals: 18, quoteSymbol: "USDT" };
const wrapped = (code: number) => ({ code: -32603, message: "outer", cause: { code, message: "inner" } });

describe("a wallet's refusal, in words", () => {
  it("names a decline, nested or not", () => {
    expect(userRejected({ code: 4001 })).toBe(true);
    expect(userRejected(wrapped(4001))).toBe(true);
    expect(failure(wrapped(4001), ctx).en).toBe("You declined in your wallet. Nothing was sent.");
  });
  it("says what to do when the wallet has not authorised the site", () => {
    const said = failure(wrapped(4100), ctx);
    expect(said.en).toMatch(
      /has not allowed this site.*connected with the account that owns the vault.*Nothing was sent/,
    );
    expect(said.ko).toContain("아무것도 보내지 않았습니다");
  });
  it("passes anything else through as the wallet said it", () => {
    expect(failure(new Error("boom\nstack"), ctx).en).toBe("Your wallet reported: boom");
  });
});
