// M3 acceptance on HSK Chain testnet (PRD C3, C4, C5, C5', C11), through the app's own route handlers with no model
// configured anywhere: every question of the set answered from the chain with a source on every line, a receipt and
// nothing replaced; every phrasing of the four controls turned into the proposal the vault would accept, by the route
// the vault requires; the vault's own hash of its limits equal to the one the app and the kernel read.
//   DARUMA_ACCEPT_OUT=<file> npx vitest run test/live/acceptance.test.ts
import { writeFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { mandateVaultAbi } from "@daruma/abi";
import { GET as askRoute } from "../../src/app/api/ask/route";
import { GET as proposeRoute } from "../../src/app/api/controls/propose/route";
import { route } from "../../src/lib/answer/ask";
import { mandateHash } from "../../src/lib/controls/mandate";
import type { Mandate } from "../../src/lib/controls/mandate";
import type { Intent } from "../../src/lib/controls/parse";
import { toUnits, type VaultState } from "../../src/lib/controls/proposal";
import { readControlFacts } from "../../src/server/controls";
import { clientFor, configFromEnv } from "../../src/server/live";
import { CASES, QUESTIONS } from "../fixture/sets";

const HANGUL = /[가-힣]/;
/** Pace under the public RPC's tolerance: one question at a time, a little apart. */
const GAP_MS = 1_200;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Wire {
  status: number;
  body: Record<string, unknown>;
  retries: number;
}

/** One request through a route handler, waiting out a rate limit or a passing RPC failure, and saying how often. */
async function call(handler: (r: NextRequest) => Promise<Response>, url: string): Promise<Wire> {
  let retries = 0;
  for (;;) {
    const res = await handler(new NextRequest(url));
    const body = (await res.json()) as Record<string, unknown>;
    if ((res.status === 429 || res.status === 503) && retries < 4) {
      retries += 1;
      await sleep(res.status === 429 ? Number(res.headers.get("retry-after") ?? "2") * 1000 : 20_000);
      continue;
    }
    return { status: res.status, body, retries };
  }
}

const report: Record<string, unknown> = {};
const write = () => {
  const out = process.env.DARUMA_ACCEPT_OUT;
  if (out) writeFileSync(out, JSON.stringify(report, null, 1));
};

describe("C3, C4: the question set on the testnet vault", () => {
  it("answers every question of the set from the chain: routed, every line tagged in both languages, a receipt, nothing replaced", async () => {
    const all = Object.entries(QUESTIONS).flatMap(([kind, qs]) => qs.map((q) => [kind, q] as const));
    const failures: string[] = [];
    const tags: Record<string, number> = {};
    const missing: Record<string, number> = {};
    let lines = 0;
    let retries = 0;
    const blocks = new Set<string>();
    for (const [kind, q] of all) {
      const w = await call(askRoute, `http://localhost/api/ask?q=${encodeURIComponent(q)}`);
      retries += w.retries;
      const b = w.body;
      const problems: string[] = [];
      if (w.status !== 200) problems.push(`HTTP ${w.status} ${JSON.stringify(b.error)}`);
      else {
        if (route(q) !== kind || b.kind !== kind) problems.push(`routed ${String(b.kind)}`);
        if (b.lang !== (HANGUL.test(q) ? "ko" : "en")) problems.push(`lang ${String(b.lang)}`);
        if (b.replaced !== false) problems.push("replaced");
        const ls = (b.lines ?? []) as { text: { en: string; ko: string }; tag: { kind: string } }[];
        if (ls.length === 0) problems.push("no lines");
        for (const l of ls) {
          lines += 1;
          tags[l.tag.kind] = (tags[l.tag.kind] ?? 0) + 1;
          if (l.tag.kind === "missing") missing[`${kind}: ${l.text.en}`] = (missing[`${kind}: ${l.text.en}`] ?? 0) + 1;
          if (!/^(live|computed|record|rule|missing)$/.test(l.tag.kind)) problems.push(`untagged: ${l.text.en}`);
          if (l.text.en.trim().length === 0) problems.push("empty English line");
          if (!HANGUL.test(l.text.ko)) problems.push(`untranslated: ${l.text.en}`);
        }
        if (((b.receipt ?? []) as unknown[]).length === 0) problems.push("no receipt");
        if (((b.violations ?? []) as unknown[]).length > 0) problems.push(`violations ${JSON.stringify(b.violations)}`);
        blocks.add(String(b.block));
      }
      if (problems.length > 0) failures.push(`${kind} ← ${q}: ${problems.join("; ")}`);
      await sleep(GAP_MS);
    }
    report.questions = { asked: all.length, lines, tags, missing, retries, blocks: blocks.size, failures };
    write();
    expect(failures).toEqual([]);
  }, 1_800_000);
});

/** The proposal each phrasing must yield, judged against the vault as the route read it. */
/**
 * Why the vault as read makes a phrasing impossible to propose, or null when it does not. A refusal is right only for
 * one of these, said in the route's words; any other refusal of a setting is a failure.
 */
function stateRefusal(want: Intent, v: VaultState): string | null {
  if (want.kind === "set") {
    const field = FIELD_OF[want.setting] as keyof Mandate;
    const current = v.mandate[field];
    const wanted =
      want.value.unit === "percent"
        ? BigInt(Math.round(Number(want.value.amount) * 100))
        : want.value.unit === "quote" && want.setting !== "dailyLoss"
          ? toUnits(want.value.amount, v.quoteDecimals)
          : want.value.unit === "quote"
            ? null
            : BigInt(want.value.amount);
    if (wanted !== null && BigInt(current as bigint | number) === wanted) return "already the setting";
    if (want.setting === "dailyLoss" && want.value.unit === "quote" && v.nav !== null) {
      const units = toUnits(want.value.amount, v.quoteDecimals);
      if (units !== null && units >= v.nav) return "at least everything the vault holds";
    }
    return null;
  }
  if (want.kind === "asset") {
    const listed = v.assets.some((a) => a.symbol.toUpperCase() === want.symbol.toUpperCase());
    if (!listed) return want.op === "stop" ? "does not trade" : "has no pool on this vault";
  }
  return null;
}

function judge(want: Intent, b: Record<string, unknown>, v: VaultState): string[] {
  const p = b.proposal as {
    ok: boolean;
    reason?: { en: string; ko: string };
    route?: { kind: string };
    changes?: { field: string; to: string | number | boolean; looser: boolean }[];
    notes?: unknown[];
  };
  const problems: string[] = [];
  if (JSON.stringify(b.intent) !== JSON.stringify(want)) problems.push(`read as ${JSON.stringify(b.intent)}`);
  if (!p.ok) {
    if (!p.reason?.en || !HANGUL.test(p.reason.ko)) problems.push("a refusal without a reason in both languages");
    // an unknown or refused phrasing must be refused; any other only when the vault's state makes it impossible,
    // and then the route must say that reason
    const because = want.kind === "unknown" || want.kind === "refused" ? null : stateRefusal(want, v);
    if (want.kind !== "unknown" && want.kind !== "refused" && (because === null || !p.reason?.en.includes(because)))
      problems.push(`refused: ${p.reason?.en ?? ""}`);
    return problems;
  }
  if (want.kind === "unknown" || want.kind === "refused") return [...problems, "proposed something it must refuse"];
  const changes = p.changes ?? [];
  const looser = changes.some((c) => c.looser);
  const kind = p.route?.kind;
  if (want.kind === "set" || want.kind === "scale") {
    if (kind !== (looser ? "queue" : "sign"))
      problems.push(`route ${String(kind)} for a ${looser ? "looser" : "tighter"} change`);
    if (changes.length === 0) problems.push("no change");
  }
  if (want.kind === "scale" && changes.some((c) => c.looser !== (want.direction === "looser")))
    problems.push("a change against the asked direction");
  if (want.kind === "set") {
    const field = FIELD_OF[want.setting];
    const c = changes.find((x) => x.field === field);
    if (c === undefined) problems.push(`no change to ${field}`);
    else {
      const expected =
        want.value.unit === "percent"
          ? String(Math.round(Number(want.value.amount) * 100))
          : want.value.unit === "quote"
            ? want.setting === "dailyLoss"
              ? null // a loss in USDT becomes a share of equity, said in a note
              : (
                  BigInt(want.value.amount.split(".")[0] ?? "0") * 10n ** 18n +
                  BigInt((want.value.amount.split(".")[1] ?? "").padEnd(18, "0") || "0")
                ).toString()
            : want.value.amount;
      if (expected !== null && String(c.to) !== expected)
        problems.push(`${field} to ${String(c.to)}, wanted ${expected}`);
      if (expected === null && (p.notes ?? []).length === 0) problems.push("a loss in USDT with no note of its share");
    }
  }
  if (want.kind === "asset" && kind !== (want.op === "stop" ? "disablePool" : "queuePool"))
    problems.push(`route ${String(kind)} for ${want.op}`);
  if (want.kind === "pause" && kind !== "pauseEntries") problems.push(`route ${String(kind)} for pause`);
  return problems;
}

const FIELD_OF: Readonly<Record<string, string>> = {
  maxTrade: "maxTradeQuote",
  dailyNotional: "dailyNotionalQuote",
  tradesPerDay: "maxTradesPerDay",
  cooldown: "cooldown",
  dailyLoss: "dailyLossBps",
  stopLoss: "stopLossBps",
  trailing: "trailingBps",
  takeProfit: "takeProfitBps",
  maxAsset: "maxAssetBps",
  minCash: "minCashBps",
};

describe("C5, C5': the four controls in words, with no model, on the testnet vault", () => {
  it("turns every phrasing into the proposal the vault would accept, by the route it requires", async () => {
    const results: { text: string; outcome: string; problems: string[] }[] = [];
    let retries = 0;
    const config = configFromEnv({ DARUMA_CHAIN_ID: "133" });
    const facts = await readControlFacts(clientFor(config), config.vault);
    for (const [text, want] of CASES) {
      if (text.length === 0) continue; // an empty message is refused by the route before parsing (INVALID_PARAMS)
      const w = await call(proposeRoute, `http://localhost/api/controls/propose?text=${encodeURIComponent(text)}`);
      retries += w.retries;
      const problems = w.status === 200 ? judge(want, w.body, facts) : [`HTTP ${w.status}`];
      const p = w.body.proposal as { ok: boolean; route?: { kind: string }; reason?: { en: string } } | undefined;
      results.push({ text, outcome: p?.ok ? `${p.route?.kind}` : `refused: ${p?.reason?.en ?? ""}`, problems });
      await sleep(GAP_MS);
    }
    const failures = results.filter((r) => r.problems.length > 0);
    const byState = results.filter((r) => r.problems.length === 0 && r.outcome.startsWith("refused"));
    report.controls = {
      phrasings: results.length,
      proposed: results.filter((r) => !r.outcome.startsWith("refused")).length,
      refusedRightly: byState.length,
      retries,
      results,
      failures: failures.length,
    };
    write();
    expect(failures).toEqual([]);
  }, 900_000);

  it("the vault's hash of its limits equals the hash of the limits the app reads", async () => {
    const config = configFromEnv({ DARUMA_CHAIN_ID: "133" });
    const client = clientFor(config);
    const f = await readControlFacts(client, config.vault);
    const onChain = await client.readContract({
      address: config.vault,
      abi: mandateVaultAbi,
      functionName: "mandateHash",
      blockNumber: f.block,
    });
    report.mandate = { block: String(f.block), version: String(f.mandate.version), hash: onChain };
    write();
    expect(mandateHash(f.mandate)).toBe(onChain);
  }, 120_000);
});
