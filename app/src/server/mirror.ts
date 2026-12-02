/**
 * The agent's public files, copied to this host from the origin (`ops/origin`): the signed record, the deployment
 * manifests and the evidence views. A serverless host has no disk the agent writes to, so with `DARUMA_ORIGIN_URL` set
 * the site fetches what the agent wrote into a local temporary folder and points the readers it already has at it
 * (`DARUMA_RECORD_DIR`, `DARUMA_EVIDENCE_DIR`, `DARUMA_DEPLOYMENTS_DIR`). A failed fetch keeps the files already there
 * and is reported; nothing is ever shown that did not come from the origin as written, and the record is believed
 * only when it verifies (`server/record.ts`), so a stale or damaged copy is refused, not trusted.
 */
import "server-only";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const MIRROR_DIR = join(tmpdir(), "daruma-mirror");
/** How old the copy may be before a reader refreshes it. */
export const MIRROR_FRESH_MS = 20_000;
const FETCH_TIMEOUT_MS = 12_000;
const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
/** The evidence views the screens read (`server/desk.ts`, `gasCost.ts`, `paperSync.ts`). */
const EVIDENCE = [
  ["view", "twin.json"],
  ["view", "spread.json"],
  ["view", "paper-sync.json"],
  ["gas", "fork-133.json"],
] as const;
const MANIFESTS = ["133.json", "177.json"] as const;

export function originUrl(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const u = env.DARUMA_ORIGIN_URL;
  return u === undefined || u === "" ? null : u.replace(/\/$/, "");
}

/** Point the readers at the copy; a folder already named in the environment is left as it is. */
export function pointAtMirror(env: Record<string, string | undefined> = process.env): boolean {
  if (originUrl(env) === null) return false;
  env.DARUMA_RECORD_DIR ??= join(MIRROR_DIR, "record");
  env.DARUMA_EVIDENCE_DIR ??= join(MIRROR_DIR, "evidence");
  env.DARUMA_DEPLOYMENTS_DIR ??= join(MIRROR_DIR, "deployments");
  return true;
}

const state = globalThis as unknown as {
  __darumaMirror?: { at: number; running: Promise<void> | null; error: string | null };
};
const mirror = (state.__darumaMirror ??= { at: 0, running: null, error: null });

async function get(url: string): Promise<Response> {
  return fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), cache: "no-store" });
}

async function put(path: string, data: Uint8Array): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  const part = `${path}.part`;
  await writeFile(part, data);
  await rename(part, path); // a reader sees the old file or the whole new one, never half
}

/** One pass: the record's day files that are new or whose size changed, the evidence views, the manifests. */
async function pass(origin: string): Promise<void> {
  const rdir = join(MIRROR_DIR, "record");
  const listing = await get(`${origin}/files/record`);
  if (!listing.ok) throw new Error(`the origin's record listing answered ${listing.status}`);
  const { files } = (await listing.json()) as { files: { name: string; size: number }[] };
  await mkdir(rdir, { recursive: true });
  const have = new Map<string, number>();
  for (const f of await readdir(rdir)) {
    if (!DAY_FILE.test(f)) continue;
    have.set(f, (await stat(join(rdir, f))).size);
  }
  const wanted = new Set<string>();
  for (const f of files) {
    if (!DAY_FILE.test(f.name)) continue;
    wanted.add(f.name);
    if (have.get(f.name) === f.size) continue;
    const res = await get(`${origin}/files/record/${f.name}`);
    if (!res.ok) throw new Error(`the origin's ${f.name} answered ${res.status}`);
    await put(join(rdir, f.name), new Uint8Array(await res.arrayBuffer()));
  }
  for (const f of have.keys()) if (!wanted.has(f)) await rm(join(rdir, f), { force: true });

  for (const [folder, name] of EVIDENCE) {
    const res = await get(`${origin}/files/evidence/${folder}/${name}`);
    const path = join(MIRROR_DIR, "evidence", folder, name);
    if (res.ok) await put(path, new Uint8Array(await res.arrayBuffer()));
    else if (res.status === 404) await rm(path, { force: true });
  }
  for (const name of MANIFESTS) {
    const res = await get(`${origin}/files/deployments/${name}`);
    const path = join(MIRROR_DIR, "deployments", name);
    if (res.ok) await put(path, new Uint8Array(await res.arrayBuffer()));
    else if (res.status === 404) await rm(path, { force: true });
  }
}

/** Refresh the copy now (one pass at a time; callers arriving meanwhile wait for it). Never throws: a failure is kept
 *  in `mirrorError` and the files already copied stay. */
export async function refreshMirror(env: Readonly<Record<string, string | undefined>> = process.env): Promise<void> {
  const origin = originUrl(env);
  if (origin === null) return;
  if (mirror.running !== null) return mirror.running;
  mirror.running = pass(origin)
    .then(() => {
      mirror.at = Date.now();
      mirror.error = null;
    })
    .catch((e: unknown) => {
      mirror.error = (e as Error).message;
    })
    .finally(() => {
      mirror.running = null;
    });
  return mirror.running;
}

/** For a reader about to look at the files: refresh first when the copy is older than `MIRROR_FRESH_MS`. A host with no
 *  origin has nothing to do. */
export async function mirrorFresh(): Promise<void> {
  if (originUrl() === null) return;
  if (Date.now() - mirror.at > MIRROR_FRESH_MS) await refreshMirror();
}

export function mirrorStatus(): { readonly at: number; readonly error: string | null } {
  return { at: mirror.at, error: mirror.error };
}
