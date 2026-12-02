/**
 * The agent's signed record from its directory of daily files, believed only when `@daruma/verify` finds the chain of
 * hashes whole and every signature by the published key (PRD C4, C7). A record that is missing, unreadable or does not
 * verify is reported as not read, never as empty.
 */
import "server-only";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseRecord, verifyRecord } from "@daruma/verify";
import type { Entry } from "../lib/answer/record";
import { configFromEnv } from "./config";
import { mirrorFresh } from "./mirror";

export interface RecordSource {
  readonly dir: string;
  /** The record's signing key as published; a record signed by any other is not believed. */
  readonly key?: string;
}

export function recordFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): RecordSource | null {
  if (!env.DARUMA_RECORD_DIR) return null;
  return { dir: env.DARUMA_RECORD_DIR, ...(env.DARUMA_RECORD_KEY ? { key: env.DARUMA_RECORD_KEY } : {}) };
}

/**
 * Whether this site serves the agent's record at `/api/record` now: it is configured and holds at least one day file.
 * The proof screen offers the download only then, so a visitor never presses a button that cannot work (Z7).
 */
export function recordPublished(src: RecordSource | null = recordFromEnv()): boolean {
  if (src === null) return false;
  try {
    return readdirSync(src.dir).some((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f));
  } catch {
    return false;
  }
}

const short = (a: string): string => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a || "?");

/** The deployment a record must be for: what its first entry, the genesis, names. */
export interface Deployment {
  readonly chainId: number;
  readonly vault: string;
}

export type RecordRead =
  | { readonly ok: true; readonly entries: Entry[] }
  | { readonly ok: false; readonly why: "unreadable" | "unverified" | "another-vault"; readonly detail: string };

/** The record read and checked: whole, signed by its key, and this deployment's (its genesis names this chain and
 *  vault). A record that verifies but is another vault's is never shown as this one's. */
export async function readRecord(src: RecordSource, deployment: Deployment = configFromEnv()): Promise<RecordRead> {
  await mirrorFresh();
  let text: string;
  try {
    const files = readdirSync(src.dir)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .sort();
    text = files.map((f) => readFileSync(join(src.dir, f), "utf8")).join("");
  } catch (e) {
    return { ok: false, why: "unreadable", detail: (e as Error).message.split("\n")[0] ?? "" };
  }
  const entries = parseRecord(text);
  const verdict = await verifyRecord(entries, src.key);
  if (!verdict.ok) return { ok: false, why: "unverified", detail: "the chain of hashes or a signature does not hold" };
  // a record with no entries yet names no vault: it is empty, not another vault's
  if (entries.length === 0) return { ok: true, entries: [] };
  const genesis = (entries[0] as unknown as { kind?: string; body?: { chainId?: unknown; vault?: unknown } }) ?? {};
  const chain = Number(genesis.body?.chainId);
  const vault = String(genesis.body?.vault ?? "").toLowerCase();
  if (genesis.kind !== "genesis" || chain !== deployment.chainId || vault !== deployment.vault.toLowerCase())
    return {
      ok: false,
      why: "another-vault",
      // addresses shortened as everywhere on screen: a full one does not wrap on a phone
      detail: `it is the record of vault ${short(vault)} on chain ${Number.isFinite(chain) ? chain : "?"}, not this vault ${short(deployment.vault)} on chain ${deployment.chainId}`,
    };
  return { ok: true, entries: entries as unknown as Entry[] };
}

/** The verified entries of this deployment's record, oldest first; null when it cannot be read, does not verify, or
 *  is another vault's. */
export async function readSignedRecord(src: RecordSource, deployment?: Deployment): Promise<Entry[] | null> {
  const r = await readRecord(src, deployment);
  return r.ok ? r.entries : null;
}
