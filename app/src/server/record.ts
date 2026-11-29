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

/** The verified entries, oldest first; null when the record cannot be read or does not verify. */
export async function readSignedRecord(src: RecordSource): Promise<Entry[] | null> {
  let text: string;
  try {
    const files = readdirSync(src.dir)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .sort();
    text = files.map((f) => readFileSync(join(src.dir, f), "utf8")).join("");
  } catch {
    return null;
  }
  const entries = parseRecord(text);
  const verdict = await verifyRecord(entries, src.key);
  return verdict.ok ? (entries as unknown as Entry[]) : null;
}
