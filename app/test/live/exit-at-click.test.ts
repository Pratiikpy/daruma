// The owner's exit built at the click, on HSK Chain testnet (F7, M2): the mandate, the pool's TWAP and a fresh quote
// read from the chain; the minimum asked is the quote less the exit slippage, never below the vault's TWAP floor.
import { createPublicClient, decodeFunctionData, getAddress, http } from "viem";
import { describe, expect, it } from "vitest";
import { mandateVaultAbi } from "@daruma/abi";
import { exitAtClick } from "../../src/client/exitAtClick";

const VAULT = getAddress("0x58767cdfc12aa4b289f2cb330b35960058db58fa");
// testnet WHSK, the asset of the deployment's one listed pool (deployments/133.json)
const WHSK = getAddress("0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6");

describe("an exit built when the owner presses the button", () => {
  it("asks for at least the vault's own TWAP floor, read at the latest block", async () => {
    const pub = createPublicClient({ transport: http("https://testnet.hsk.xyz") });
    const qty = 10n ** 18n;
    const x = await exitAtClick(pub as never, 133, VAULT, WHSK, qty);
    expect(x.to).toBe(VAULT);
    expect(x.twapFloor).toBeGreaterThan(0n);
    expect(x.minOut).toBeGreaterThanOrEqual(x.twapFloor);
    const call = decodeFunctionData({ abi: mandateVaultAbi, data: x.data });
    expect(call.functionName).toBe("ownerExit");
    expect(call.args).toEqual([WHSK, qty, x.minOut]);
  }, 60_000);
});
