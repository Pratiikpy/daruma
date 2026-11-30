// The count of tests by kind (F5, PRD Q10): the classification rules, and the count from each runner's listing.
import { describe, expect, it } from "vitest";
import {
  countTests,
  forgeKind,
  pyKind,
  solidityTestsWithArguments,
  tally,
  VITEST_SUITES,
  type CountDeps,
} from "./lib/testCount.mts";

describe("each test has one kind", () => {
  it("pytest: live before property before fork, else unit", () => {
    const t = { id: "x", fork: false, live: false, property: false };
    expect(pyKind(t)).toBe("unit");
    expect(pyKind({ ...t, fork: true })).toBe("fork");
    expect(pyKind({ ...t, property: true, fork: true })).toBe("property");
    expect(pyKind({ ...t, live: true, property: true })).toBe("live");
  });

  it("forge: invariant, then a test with arguments (fuzzed), then a fork file, else unit", () => {
    expect(forgeKind({ file: "test/A.t.sol", name: "test_x", takesArguments: false })).toBe("unit");
    expect(forgeKind({ file: "test/A.fork.t.sol", name: "test_x", takesArguments: false })).toBe("fork");
    expect(forgeKind({ file: "test/A.fork.t.sol", name: "testFuzz_x", takesArguments: true })).toBe("property");
    expect(forgeKind({ file: "test/A.fork.t.sol", name: "invariant_x", takesArguments: false })).toBe("invariant");
  });

  it("reads which Solidity tests take arguments", () => {
    const src = `
      function test_plain() public { }
      function testFuzz_size(uint256 amount, address who) public { }
      function invariant_solvent() public view { }
      function helper(uint256 x) internal { }`;
    expect([...solidityTestsWithArguments(src)]).toEqual(["testFuzz_size"]);
  });

  it("names a kind for every suite CI runs", () => {
    expect(VITEST_SUITES.find((s) => s.dir === "test/engine")?.kind).toBe("fault");
    expect(VITEST_SUITES.find((s) => s.pkg === "gateway" && s.dir === "test/sim")?.kind).toBe("fork");
    expect(VITEST_SUITES.filter((s) => s.dir === "test/live").every((s) => s.kind === "live")).toBe(true);
  });
});

describe("the count", () => {
  it("adds every runner's listing, one kind per test", () => {
    const deps: CountDeps = {
      root: "/r",
      read: () => "function testFuzz_a(uint256 x) public {}",
      run: (cmd, args, cwd) => {
        if (cmd === "npx")
          return JSON.stringify(cwd.endsWith("/gateway") && args.includes("test/engine") ? [{ name: "e" }] : []);
        if (cmd === "uv")
          return JSON.stringify([
            { id: "a", fork: true, live: false, property: false },
            { id: "b", fork: false, live: true, property: false },
          ]);
        return JSON.stringify({ "test/A.fork.t.sol": { A: ["testFuzz_a", "test_b", "invariant_c"] } });
      },
    };
    expect(countTests(deps)).toEqual({ unit: 0, property: 1, invariant: 1, fork: 2, fault: 1, live: 1, total: 6 });
  });

  it("totals what it is given", () => {
    expect(tally(["unit", "unit", "live"])).toMatchObject({ unit: 2, live: 1, total: 3 });
  });
});
