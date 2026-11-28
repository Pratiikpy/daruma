import { describe, expect, it } from "vitest";
import { markedFacts, uncheckedNumbers } from "./lib/readmeFacts.mts";

describe("README numbers", () => {
  it("reads every marked fact with its value", () => {
    const text = "Chain id <!--f:chain-id-->177<!--/f--> and <!--f:tests-->42 tests<!--/f-->.";
    expect(markedFacts(text)).toEqual([
      { id: "chain-id", value: "177" },
      { id: "tests", value: "42 tests" },
    ]);
  });

  it("finds a number that no marker covers", () => {
    expect(uncheckedNumbers("The vault has 13 checks.")).toEqual(["The vault has 13 checks."]);
  });

  it("passes numbers inside markers, code, links and URLs", () => {
    const text = [
      "Chain <!--f:chain-id-->177<!--/f-->.",
      "Run `forge test -vvv` or see [the guide](docs/step2.md).",
      "```",
      "cast call 0x1234",
      "```",
      "Explorer: https://hsk.blockscout.com/tx/0xabc123",
    ].join("\n");
    expect(uncheckedNumbers(text)).toEqual([]);
  });

  it("passes listed names that contain a digit, but not a quantity beside them", () => {
    expect(uncheckedNumbers("HSKSwap is a Uniswap V3 deployment reached through SwapRouter02.")).toEqual([]);
    expect(uncheckedNumbers("Uniswap V3 has 3 pools here.")).toEqual(["has 3 pools here."]);
  });

  it("does not let an unclosed marker hide the rest of the page", () => {
    expect(uncheckedNumbers("<!--f:x-->5 and 6 more")).toEqual(["5 and 6 more"]);
  });
});
