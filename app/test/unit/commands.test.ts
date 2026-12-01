// Z6 (PRD V12): every published command comes from one registry, and each built command is the registered form.
import { describe, expect, it } from "vitest";
import {
  claimsCommand,
  COMMANDS,
  deployCheckCommand,
  excluded,
  registered,
  replayCommand,
  spreadCommand,
  twinCommand,
  verifyRecordCommand,
  gasCommand,
} from "../../src/lib/commands";

describe("the published commands", () => {
  it("each builder writes a command its registry entry recognises", () => {
    const built: [string, string][] = [
      ["twin", twinCommand(1000)],
      ["spread", spreadCommand(1795946478071)],
      ["replay", replayCommand(8)],
      ["verify-record", verifyRecordCommand()],
      [
        "verify-record",
        verifyRecordCommand({
          rpc: "https://testnet.hsk.xyz",
          vault: "0x58767cdfc12aa4b289f2cb330b35960058db58fa",
          fromBlock: 36_346_319n,
        }),
      ],
      [
        "gas",
        gasCommand({
          rpc: "http://127.0.0.1:8545",
          vault: "0x58767cdfc12aa4b289f2cb330b35960058db58fa",
          fromBlock: 1n,
        }),
      ],
      [
        "gas",
        gasCommand({
          rpc: "https://testnet.hsk.xyz",
          vault: "0x58767cdfc12aa4b289f2cb330b35960058db58fa",
          fromBlock: 1n,
        }),
      ],
      ["deploy-check", deployCheckCommand(["deployments/133.json", "deployments/177.json"])],
      ["claims", claimsCommand()],
    ];
    for (const [id, cmd] of built) expect(registered(cmd)?.id, cmd).toBe(id);
    expect(new Set(built.map(([id]) => id))).toEqual(new Set(COMMANDS.map((c) => c.id)));
  });

  it("runs from the repository's root with the core's own environment", () => {
    expect(twinCommand(1000)).toBe("uv run --project core python -m daruma_core.analysis twin --seeds 1000 --check");
    expect(
      verifyRecordCommand({
        rpc: "https://testnet.hsk.xyz",
        vault: "0x58767cdfc12aa4b289f2cb330b35960058db58fa",
        fromBlock: 1n,
      }),
    ).toBe(
      "uv run --project core python -m daruma_core.ledger verify daruma-record.jsonl --rpc https://testnet.hsk.xyz --vault 0x58767cdfc12aa4b289f2cb330b35960058db58fa --from-block 1",
    );
    expect(replayCommand(8)).toBe(
      "uv run --project core python -m daruma_core.ledger replay daruma-record.jsonl --seq 8",
    );
  });

  it("knows nothing it was not told: a placeholder, a bare module call or another path is not registered", () => {
    for (const cmd of [
      "python -m daruma_core.analysis twin --seeds 1000",
      "uv run --project core python -m daruma_core.ledger replay <record> --since x --until x",
      "uv run --project core python -m daruma_core.execution evidence/raw/133 --at 1795946478071",
      "uv run --project core python -m daruma_core.ledger verify daruma-record.jsonl; rm -rf /",
      // a local node other than paper mode's loopback is not one a visitor can reach
      "uv run --project core python -m daruma_core.analysis gas --rpc http://10.0.0.5:8545 --vault 0x58767cdfc12aa4b289f2cb330b35960058db58fa --from-block 1",
      // the anchored form only with all three, a real address and a whole block number
      "uv run --project core python -m daruma_core.ledger verify daruma-record.jsonl --rpc https://testnet.hsk.xyz",
      "uv run --project core python -m daruma_core.ledger verify daruma-record.jsonl --rpc https://x --vault 0x12 --from-block 1",
      "uv run --project core python -m daruma_core.ledger verify daruma-record.jsonl --rpc http://x --vault 0x58767cdfc12aa4b289f2cb330b35960058db58fa --from-block 1",
    ])
      expect(registered(cmd), cmd).toBeNull();
  });

  it("names the deploy as excluded, with why", () => {
    const e = excluded("uv run --project core python -m daruma_core.deploy testnet --key-file ../.secrets/x.env");
    expect(e?.why).toContain("spends funds");
    expect(excluded(deployCheckCommand(["deployments/133.json"]))).toBeNull();
  });
});
