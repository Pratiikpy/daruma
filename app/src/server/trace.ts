/**
 * The activity trace's sources (PRD C7, F46): the signed record, verified, and the agent engine's journal through the
 * gateway's relay token (which opens this list and nothing that changes anything). Each says when it could not be read.
 */
import "server-only";
import { readRecord } from "../lib/answer/record";
import { buildTrace, type IntentRowView, type TraceStep } from "../lib/answer/trace";
import { readSignedRecord, recordFromEnv } from "./record";
import type { GatewayConfig } from "./relay";

export interface Trace {
  readonly steps: readonly TraceStep[];
  readonly recordRead: boolean;
  readonly gatewayRead: boolean;
}

async function intents(g: GatewayConfig): Promise<IntentRowView[] | null> {
  try {
    const res = await fetch(`${g.url}/v1/intents`, {
      headers: g.token ? { authorization: `Bearer ${g.token}` } : {},
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { intents?: IntentRowView[] };
    return j.intents ?? [];
  } catch {
    return null;
  }
}

export async function readTrace(g: GatewayConfig): Promise<Trace> {
  const src = recordFromEnv();
  const [entries, rows] = await Promise.all([src === null ? Promise.resolve(null) : readSignedRecord(src), intents(g)]);
  const steps = buildTrace(entries === null ? null : readRecord(entries).steps, rows);
  return { steps, recordRead: entries !== null, gatewayRead: rows !== null };
}
