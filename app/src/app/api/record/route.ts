// The agent's signed record as a download (PRD V5): the daily files in order, exactly as the core wrote them, for the
// visitor's browser to verify with no help from this server. A read: nothing changes. When this app is not given the
// record (`DARUMA_RECORD_DIR`), it says so rather than serving anything else.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { NextRequest } from "next/server";
import { limited } from "../../../server/limit";
import { recordFromEnv } from "../../../server/record";
import { labelled } from "../../../server/mode";

export const dynamic = "force-dynamic";

const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

function handleGET(req: NextRequest): Response {
  const slow = limited(req);
  if (slow !== null) return slow;
  const src = recordFromEnv();
  const missing = (message: string) =>
    new Response(JSON.stringify({ error: { code: "NO_RECORD", message } }), {
      status: 404,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  if (src === null) return missing("This site does not publish the agent's record.");
  let text: string;
  try {
    const files = readdirSync(src.dir)
      .filter((f) => DAY_FILE.test(f))
      .sort();
    if (files.length === 0) return missing("The agent's record has no entries yet.");
    text = files.map((f) => readFileSync(join(src.dir, f), "utf8")).join("");
  } catch {
    return missing("The agent's record could not be read just now.");
  }
  return new Response(text, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "content-disposition": 'attachment; filename="daruma-record.jsonl"',
      "cache-control": "no-store",
    },
  });
}

export async function GET(...args: Parameters<typeof handleGET>): Promise<Response> {
  return labelled(await handleGET(...args));
}
