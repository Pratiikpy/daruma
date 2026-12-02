/**
 * The sync trader's latest report (F1; `core/paper/sync.py`): how far each tracked pool on the paper chain stands
 * from mainnet's price after its last sync, and when that was. Paper mode shows it beside the PAPER note, so a
 * visitor sees how closely the paper market follows the real one.
 */
import "server-only";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { mirrorFresh } from "./mirror";
import { evidenceDir } from "./desk";
import type { PaperSync } from "../lib/mode";

export async function readPaperSync(dir: string = evidenceDir()): Promise<PaperSync | null> {
  await mirrorFresh();
  try {
    const v = JSON.parse(await readFile(join(dir, "view", "paper-sync.json"), "utf8")) as {
      atMs?: number;
      pools?: { priceBps: number }[];
      error?: string;
      errors?: Record<string, string>;
    };
    if (typeof v.atMs !== "number") return null;
    const pools = v.pools ?? [];
    const worst = pools.reduce((w, p) => Math.max(w, Math.abs(Number(p.priceBps))), 0);
    const error = v.error ?? (v.errors ? Object.keys(v.errors).length + " pools could not be synced" : null);
    return { atMs: v.atMs, worstBps: worst, pools: pools.length, error };
  } catch {
    return null;
  }
}
