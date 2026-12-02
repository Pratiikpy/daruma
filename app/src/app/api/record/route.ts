// The agent's signed record as a download (PRD V5): the daily files in order, exactly as the core wrote them, for the
// visitor's browser to verify with no help from this server. A read: nothing changes. When this app is not given the
// record (`DARUMA_RECORD_DIR`), it says so rather than serving anything else.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { NextRequest } from "next/server";
import { limited } from "../../../server/limit";
import { mirrorFresh } from "../../../server/mirror";
import { recordFromEnv } from "../../../server/record";
import { labelled } from "../../../server/mode";

export const dynamic = "force-dynamic";

const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

async function handleGET(req: NextRequest): Promise<Response> {
  const slow = limited(req);
  if (slow !== null) return slow;
  await mirrorFresh();
  const src = recordFromEnv();
  const missing = (message: string) =>
    new Response(JSON.stringify({ error: { code: "NO_RECORD", message } }), {
      status: 404,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  if (src === null) return missing("This site does not publish the agent's record.");
  let joined: Joined;
  try {
    const files = readdirSync(src.dir)
      .filter((f) => DAY_FILE.test(f))
      .sort();
    if (files.length === 0) return missing("The agent's record has no entries yet.");
    joined = join_(src.dir, files);
  } catch {
    return missing("The agent's record could not be read just now.");
  }
  const headers = {
    etag: joined.etag,
    "content-type": "application/x-ndjson; charset=utf-8",
    "content-disposition": 'attachment; filename="daruma-record.jsonl"',
    // the visitor's browser keeps it and asks again with its tag: unchanged, it gets a 304 and no body
    "cache-control": "no-cache",
  };
  if (req.headers.get("if-none-match") === joined.etag) return new Response(null, { status: 304, headers });
  return new Response(joined.text, { headers });
}

interface Joined {
  readonly key: string;
  readonly etag: string;
  readonly text: string;
}
let last: Joined | null = null;

/**
 * The day files joined, read again only when one changed (F7 security review): a file's name, size and time of last
 * change make the key, so a stranger asking in a loop costs a directory listing, not every file read and joined.
 */
function join_(dir: string, files: readonly string[]): Joined {
  const key = files
    .map((f) => {
      const st = statSync(join(dir, f));
      return `${f}:${st.size}:${st.mtimeMs}`;
    })
    .join("|");
  if (last !== null && last.key === key) return last;
  const text = files.map((f) => readFileSync(join(dir, f), "utf8")).join("");
  last = { key, etag: `"${createHash("sha256").update(text).digest("hex").slice(0, 32)}"`, text };
  return last;
}

export async function GET(...args: Parameters<typeof handleGET>): Promise<Response> {
  return labelled(await handleGET(...args));
}
