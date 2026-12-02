// The attack panel overrides the vault's storage at fixed positions (src/lib/attacks.ts, SLOT). Those positions are
// the compiler's, and a new vault version moved them once (v2: the day's counters went from s+22/s+23 to s+29/s+30), so
// the split-trade scenario was accepted by the vault it was meant to be refused by. This reads them from the compiler.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SLOT } from "../../src/lib/attacks";

const CONTRACTS = join(__dirname, "..", "..", "..", "contracts");

function layout(): Record<string, bigint> | null {
  try {
    const out = execFileSync("forge", ["inspect", "src/MandateVault.sol:MandateVault", "storageLayout", "--json"], {
      cwd: CONTRACTS,
      encoding: "utf8",
      timeout: 240_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const d = JSON.parse(out) as {
      storage: { label: string; slot: string; type: string }[];
      types: Record<string, { members?: { label: string; slot: string; offset: number }[] }>;
    };
    const s = d.storage.find((x) => x.label === "s");
    if (s === undefined) return null;
    const base = BigInt(s.slot);
    const slots: Record<string, bigint> = { s: base };
    for (const m of d.types[s.type]?.members ?? []) slots[m.label] = base + BigInt(m.slot);
    return slots;
  } catch {
    return null; // no forge here: the CI job that has it runs this
  }
}

describe("the attack panel's storage positions are the vault's", () => {
  const slots = layout();
  it.skipIf(slots === null)("loosenAt and the day's counters sit where the scenarios write them", () => {
    expect(slots?.["s"]).toBe(2n);
    expect(slots?.["loosenAt"]).toBe(SLOT.vaultLoosenAt);
    expect(slots?.["day"]).toBe(SLOT.vaultDay);
    expect(slots?.["dayNotional"]).toBe(SLOT.vaultDay); // packed with `day`: day in the low 64 bits, then the total
    expect(slots?.["dayTrades"]).toBe(SLOT.vaultDayCounters);
    expect(slots?.["lastTradeAt"]).toBe(SLOT.vaultDayCounters);
  });
});
