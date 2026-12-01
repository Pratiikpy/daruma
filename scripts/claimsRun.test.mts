/**
 * The claims checker checks what each row claims: a test row runs its test and fails when the test does, not when the
 * file merely exists; a judge row passes only on the step it names, and a judge run that stopped fails every judge row.
 */
import { describe, expect, it } from "vitest";
import { type RunDeps, judgeVerdict, runTest } from "./lib/claimsRun.mts";

const deps = (over: Partial<RunDeps> = {}): RunDeps => ({
  root: "/repo",
  exists: () => true,
  read: () => "",
  spawn: () => ({ status: 0, stdout: "Tests  3 passed (3)" }),
  hasPackage: (dir) => dir === "/repo/app",
  ...over,
});

describe("a test row runs its test ", () => {
  it("fails when the test fails, though the file exists", () => {
    const failing = deps({ spawn: () => ({ status: 1, stdout: "Tests  1 failed | 2 passed (3)" }) });
    expect(runTest("app/src/x.test.ts", failing)).toEqual({
      ok: false,
      why: "Tests  1 failed | 2 passed (3)",
    });
  });

  it("passes when the test passes, run in the package that owns it", () => {
    let ranIn = "";
    const passing = deps({
      spawn: (_cmd, _args, cwd) => ((ranIn = cwd), { status: 0, stdout: "Tests  3 passed (3)" }),
    });
    expect(runTest("app/src/x.test.ts", passing)).toEqual({ ok: true, why: "Tests  3 passed (3)" });
    expect(ranIn).toBe("/repo/app");
  });

  it("fails a row whose test file is not there", () => {
    expect(runTest("app/src/gone.test.ts", deps({ exists: () => false }))).toEqual({
      ok: false,
      why: "does not exist",
    });
  });
});

describe("a pytest row runs in the Python core", () => {
  it("passes only when tests ran and none failed or was skipped", () => {
    let ranIn = "";
    const passing = deps({ spawn: (_c, _a, cwd) => ((ranIn = cwd), { status: 0, stdout: "12 passed in 0.31s" }) });
    expect(runTest("core/tests/test_kernel.py", passing)).toEqual({ ok: true, why: "12 passed in 0.31s" });
    expect(ranIn).toBe("/repo/core");
    const skipped = deps({ spawn: () => ({ status: 0, stdout: "3 passed, 1 skipped in 0.2s" }) });
    expect(runTest("core/tests/test_kernel.py", skipped)).toMatchObject({ ok: false });
    const none = deps({ spawn: () => ({ status: 5, stdout: "no tests ran in 0.01s" }) });
    expect(runTest("core/tests/test_kernel.py", none)).toMatchObject({ ok: false });
  });

  it("says why a failing test failed, from pytest's own error lines", () => {
    const stdout = ["F.", "E       ForkError: the node did not answer", "E       assert False", "1 failed, 1 passed"];
    const failing = deps({ spawn: () => ({ status: 1, stdout: stdout.join("\n") }) });
    expect(runTest("core/tests/test_arb_fork.py", failing)).toEqual({
      ok: false,
      why: "1 failed, 1 passed\n    E       ForkError: the node did not answer\n    E       assert False",
    });
  });
});

describe("a judge row passes only on its own step ", () => {
  const steps = [
    { ok: true, what: "decision #1 settles on both prices" },
    { ok: false, what: "vault rejects a same-block commitment" },
  ];
  it("passes on its named step, fails on a failed one, and fails when no step names it", () => {
    expect(judgeVerdict(steps, "decision #1").ok).toBe(true);
    expect(judgeVerdict(steps, "same-block").ok).toBe(false);
    expect(judgeVerdict(steps, "nothing like this").ok).toBe(false);
    expect(judgeVerdict(steps, "").ok, "a judge row must name its step").toBe(false);
  });

  it("fails every row when the judge run stopped, however its own step went", () => {
    const stopped = [...steps, { ok: false, what: "judge-check stopped: socket hang up (every step)" }];
    expect(judgeVerdict(stopped, "decision #1").ok).toBe(false);
  });
});
