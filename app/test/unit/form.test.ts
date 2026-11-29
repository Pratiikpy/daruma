// PRD C6: the limits form covers every mandate field, each mapped to one key; what it shows reads back to the same
// vault value; and what the vault would refuse is refused in words before anything is signed.
import { describe, expect, it } from "vitest";
import { FIELDS, invalid, type Mandate } from "../../src/lib/controls/mandate";
import { COVERED, FORM, formValue, patchFromForm, rangeOf, readField, type Entry } from "../../src/lib/limits/form";
import { buildPresets } from "../../src/lib/limits/presets";

const NOW = 1_795_915_172;
const C = { quoteDecimals: 18, quoteSymbol: "USDT", maxTwapWindow: 480, now: NOW };
// the testnet vault's mandate as applied at version 4 (deployments/133.json, then tightened)
const M: Mandate = {
  version: 4n,
  expiry: 1_798_471_282n,
  maxTradeQuote: 20n * 10n ** 18n,
  dailyNotionalQuote: 100n * 10n ** 18n,
  dailyCostQuote: 2n * 10n ** 18n,
  maxTradesPerDay: 10,
  cooldown: 600,
  maxAssetBps: 6_000,
  minCashBps: 3_000,
  maxSlippageBps: 100,
  maxSpotTwapBps: 150,
  maxRefDevBps: 300,
  maxImpactBps: 100,
  dailyLossBps: 250,
  minTradeProbBps: 5_500,
  stopLossBps: 300,
  trailingBps: 0,
  maxHolding: 0,
  takeProfitBps: 0,
  exitSlipBps: 100,
  twapWindow: 450,
  heartbeatTimeout: 7_200,
  closeOnHalt: true,
};

describe("the limits form", () => {
  it("has every mandate field once, the vault's twelve first-named ones on top", () => {
    expect(COVERED).toEqual(FIELDS);
    expect(new Set(FORM.map((x) => x.field)).size).toBe(FORM.length);
    expect(FORM.length).toBe(FIELDS.length);
    expect(FORM.filter((x) => x.main).length).toBe(11);
    for (const x of FORM) {
      expect(x.sentence.en).toContain("…");
      expect(x.sentence.ko).toContain("…");
      expect(x.sentence.ko).toMatch(/[가-힣]/);
    }
  });

  it("shows each value as text that reads back to the same vault value", () => {
    const presets = buildPresets({ ...C, equity: 10n ** 20n, pool: null }).map((p) => ({ ...p.mandate, version: 5n }));
    for (const m of [M, ...presets]) {
      for (const x of FORM) {
        // an expiry inside a day is shown as its date; the form keeps it exact unless the owner edits it (below)
        if (x.field === "expiry" && (Number(m.expiry) < NOW || (m.expiry + 1n) % 86_400n !== 0n)) continue;
        const shown = formValue(x.field, m, C);
        const back = readField(x.field, shown.text, C, shown.unit);
        expect(back, `${x.field} = ${shown.text} ${shown.unit}`).toEqual({ ok: true, value: m[x.field] });
      }
    }
  });

  it("changes only what the owner edited, keeping the vault's exact values elsewhere", () => {
    const shown = Object.fromEntries(FORM.map((x) => [x.field, formValue(x.field, M, C)])) as Record<string, Entry>;
    expect(patchFromForm(shown, M, C)).toEqual({ patch: {}, errors: {} });
    const edited = { ...shown, dailyLossBps: { text: "2", unit: "%" }, cooldown: { text: "1", unit: "h" } };
    expect(patchFromForm(edited, M, C)).toEqual({ patch: { dailyLossBps: 200, cooldown: 3_600 }, errors: {} });
    const wrong = { ...shown, exitSlipBps: { text: "9", unit: "%" } };
    expect(patchFromForm(wrong, M, C).errors.exitSlipBps?.en).toMatch(/0.01% to 5%/);
    // the same value typed another way is no change
    expect(patchFromForm({ ...shown, cooldown: { text: "600", unit: "s" } }, M, C).patch).toEqual({});
  });

  it("reads plain answers in their units", () => {
    expect(readField("maxTradeQuote", "25", C)).toEqual({ ok: true, value: 25n * 10n ** 18n });
    expect(readField("maxTradeQuote", "1,000.5", C)).toEqual({ ok: true, value: 10_005n * 10n ** 17n });
    expect(readField("dailyLossBps", "2.5", C)).toEqual({ ok: true, value: 250 });
    expect(readField("cooldown", "1.5", C, "h")).toEqual({ ok: true, value: 5_400 });
    expect(readField("maxHolding", "3", C, "d")).toEqual({ ok: true, value: 259_200 });
    expect(readField("expiry", "2026-12-31", C)).toEqual({
      ok: true,
      value: BigInt(Date.UTC(2026, 11, 31) / 1000 + 86_399),
    });
    expect(readField("closeOnHalt", "keep", C)).toEqual({ ok: true, value: false });
    expect(readField("stopLossBps", "", C)).toEqual({ ok: true, value: 0 });
  });

  it("refuses in words what the vault would refuse, before anything is signed", () => {
    const refused = (field: Parameters<typeof readField>[0], text: string, unit?: string) => {
      const r = readField(field, text, C, unit);
      expect(r.ok, `${field} ${text}`).toBe(false);
      return r.ok ? "" : r.why.en;
    };
    expect(refused("dailyLossBps", "100")).toMatch(/0% to 99.99%/);
    expect(refused("maxAssetBps", "100.5")).toMatch(/0% to 100%/);
    expect(refused("exitSlipBps", "6")).toMatch(/0.01% to 5%/);
    expect(refused("maxImpactBps", "0")).toMatch(/0.01%/);
    expect(refused("twapWindow", "10", "min")).toMatch(/what the pools' price history covers/);
    expect(refused("twapWindow", "4", "min")).toMatch(/5 min/);
    expect(refused("maxTradesPerDay", "2.5")).toMatch(/whole number/);
    expect(refused("maxTradesPerDay", "70000")).toMatch(/65,535/);
    expect(refused("expiry", "2020-01-01")).toMatch(/after today/);
    expect(refused("expiry", "2026-02-30")).toMatch(/does not exist/);
    expect(refused("maxTradeQuote", "-3")).toMatch(/number/);
    expect(refused("maxTradeQuote", "1.0000000000000000001")).toMatch(/18 decimal/);
    expect(refused("dailyLossBps", "2.555")).toMatch(/two decimal/);
    expect(refused("maxTradeQuote", "")).toMatch(/Write a number/);
    expect(refused("cooldown", "1.00001", "s")).toMatch(/decimal|whole number of seconds/);
    expect(refused("closeOnHalt", "maybe")).toMatch(/close or keep/);
  });

  it("allows exactly what the vault's own validation allows at each edge", () => {
    for (const x of FORM) {
      if (x.kind === "date" || x.kind === "choice" || x.kind === "quote") continue;
      const r = rangeOf(x.field, C);
      for (const [v, ok] of [
        [r.min, true],
        [r.max, true],
      ] as const) {
        const m = { ...M, [x.field]: typeof M[x.field] === "bigint" ? v : Number(v) } as Mandate;
        // the twap ceiling is the pools' history, which the vault checks when applying, not in `validate`
        if (x.field === "twapWindow" || !ok) continue;
        expect(invalid(m), `${x.field} at ${v}`).toBeNull();
      }
      if (r.min > 0n && x.field !== "twapWindow") {
        const below = { ...M, [x.field]: Number(r.min - 1n) } as Mandate;
        expect(invalid(below), `${x.field} below its range`).not.toBeNull();
      }
    }
    for (const field of ["dailyLossBps", "stopLossBps", "maxSlippageBps", "exitSlipBps", "maxAssetBps"] as const) {
      const r = rangeOf(field, C);
      expect(invalid({ ...M, [field]: Number(r.max + 1n) } as Mandate), `${field} above its range`).not.toBeNull();
    }
  });
});
