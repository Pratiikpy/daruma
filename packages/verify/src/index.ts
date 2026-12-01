// Verifies Daruma's record with nothing but Web Crypto, so it runs in any modern browser with no server and no
// library, and in Node the same way. It recomputes the chain the core writes (core/src/daruma_core/ledger/chain.py),
// checks every Ed25519 signature against the key the genesis entry publishes, and checks the decision book's
// anchors against the record. The approach is binance-governor's in-browser verifier (canonicalize, SHA-256 and
// Ed25519 with crypto.subtle only), fitted to Daruma's entries: tests/ledger.test.ts runs it on a record the Python
// core wrote, so the two can never disagree unnoticed.

export const GENESIS_PREV = "0".repeat(64);

export interface Entry {
  readonly seq: string;
  readonly kind: string;
  readonly at: string;
  readonly body: Record<string, unknown>;
  readonly prev: string;
  readonly hash: string;
  readonly sig: string;
}

export interface Verdict {
  readonly ok: boolean;
  /** The recomputed head: the hash of the last entry that verified. */
  readonly head: string;
  readonly count: number;
  /** The first entry that failed, if any. */
  readonly brokenAt: number | null;
  readonly problems: readonly string[];
}

/** One `Anchored` event of the decision book. */
export interface Anchored {
  readonly index: number;
  readonly root: string;
  readonly fromRecord: number;
  readonly toRecord: number;
  readonly prevRoot: string;
}

const KINDS = new Set([
  "genesis",
  "snapshot",
  "reference",
  "view",
  "plan",
  "ruling",
  "approval",
  "decision",
  "intent",
  "fill",
  "settlement",
  "anchor",
  "keeper",
  "safety",
  "hypothesis",
  "verdict",
  "void",
  "arbFacts",
  "arbRuling",
  "arbResult",
  "markout",
  "rule",
]);

/**
 * The core's canonical JSON for values read back from the record: keys sorted at every depth, no whitespace. The
 * record holds every integer as a decimal string already, so a number here means the file was edited.
 */
export function canonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") throw new Error("the record holds integers as decimal strings, never as numbers");
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object") {
    const o = value as Record<string, unknown>;
    const keys = Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort(byCodePoint);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  throw new Error(`no canonical form for ${typeof value}`);
}

/**
 * Order two keys as Python's `sorted` does: by Unicode code point. JavaScript's `<` compares UTF-16 code units, which
 * puts a character above U+FFFF (a surrogate pair) before U+E000 to U+FFFF; the core would then hash a different text.
 */
export function byCodePoint(x: string, y: string): number {
  const a = Array.from(x, (c) => c.codePointAt(0) as number);
  const b = Array.from(y, (c) => c.codePointAt(0) as number);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

function bytes(h: string): Uint8Array<ArrayBuffer> {
  if (!/^([0-9a-f]{2})*$/.test(h)) throw new Error("not lower-case hex");
  const out = new Uint8Array(new ArrayBuffer(h.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** The hash an entry is chained and signed by: SHA-256 of its position, time, kind, body and previous hash. */
export async function entryHash(e: Pick<Entry, "seq" | "kind" | "at" | "body" | "prev">): Promise<string> {
  const text = canonical({ seq: e.seq, kind: e.kind, at: e.at, body: e.body, prev: e.prev });
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

async function signatureOk(hashHex: string, sigHex: string, keyHex: string): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey("raw", bytes(keyHex), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, bytes(sigHex), bytes(hashHex));
  } catch {
    return false;
  }
}

const RAW = new WeakMap<object, string>();
const FIELDS = ["at", "body", "hash", "kind", "prev", "seq", "sig"];

/**
 * The entries of a downloaded record: one JSON object per line, the daily files concatenated in date order. Each
 * entry remembers the line it came from, so `verifyRecord` can require the line to be its own canonical form.
 */
export function parse(text: string): Entry[] {
  return text
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const e = JSON.parse(l) as Entry;
      if (e !== null && typeof e === "object") RAW.set(e, l);
      return e;
    });
}

/**
 * Recompute the chain and check every signature against the genesis key (and against `expectKey`, when given). The
 * same five checks as the core: sequence, link, hash, signature, key.
 */
export async function verifyRecord(entries: readonly Entry[], expectKey?: string): Promise<Verdict> {
  const problems: string[] = [];
  let brokenAt: number | null = null;
  const fail = (i: number, why: string): void => {
    problems.push(`entry ${i}: ${why}`);
    brokenAt ??= i;
  };
  if (entries.length === 0) return { ok: true, head: GENESIS_PREV, count: 0, brokenAt: null, problems };
  const first = entries[0] as Entry;
  const genesisBody = first.body !== null && typeof first.body === "object" ? first.body : {};
  const key =
    first.kind === "genesis" &&
    typeof genesisBody.publicKey === "string" &&
    /^[0-9a-f]{64}$/.test(genesisBody.publicKey)
      ? genesisBody.publicKey
      : "";
  if (key === "") fail(0, "entry 0 is not a genesis entry with a public key");
  if (expectKey !== undefined && key !== expectKey) fail(0, "the genesis key is not the expected key");
  let prev = GENESIS_PREV;
  let head = GENESIS_PREV;
  let lastAt = "";
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i] as Entry;
    if (e === null || typeof e !== "object" || e.body === null || typeof e.body !== "object" || Array.isArray(e.body)) {
      fail(i, "it is not an entry");
      continue;
    }
    const keys = Object.keys(e).sort();
    if (keys.join() !== FIELDS.join()) fail(i, "it does not have exactly the fields of an entry");
    const raw = RAW.get(e);
    try {
      if (raw !== undefined && canonical(e) !== raw) fail(i, "the line is not in the record's canonical form");
    } catch {
      fail(i, "the line is not in the record's canonical form");
    }
    if (e.seq !== String(i)) fail(i, `seq is ${e.seq}, expected ${i}`);
    if (typeof e.at !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(e.at) || e.at < lastAt) {
      fail(i, "its time is malformed or earlier than the entry before it");
    } else lastAt = e.at;
    if (!/^[0-9a-f]{64}$/.test(e.hash) || !/^[0-9a-f]{128}$/.test(e.sig)) {
      fail(i, "its hash or signature is not lower-case hex of the right length");
    }
    if (e.prev !== prev) fail(i, "prev does not chain to the entry before it");
    if (!KINDS.has(e.kind)) fail(i, `unknown kind ${e.kind}`);
    if (i > 0 && e.kind === "genesis") fail(i, "a second genesis entry");
    let recomputed = "";
    try {
      recomputed = await entryHash(e);
    } catch (error) {
      fail(i, `it cannot be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (recomputed !== e.hash) fail(i, "its hash does not match its contents");
    else if (key === "" || !(await signatureOk(e.hash, e.sig, key))) fail(i, "the signature does not verify");
    if (brokenAt === null) head = e.hash;
    prev = e.hash;
  }
  return { ok: problems.length === 0, head, count: entries.length, brokenAt, problems };
}

/** What the book itself says at the block the anchors were read at: `anchorCount()` and `lastRoot()`. */
export interface BookState {
  readonly anchorCount: number;
  readonly lastRoot: string;
}

/**
 * The book's anchors against the record, as the core checks them (core/src/daruma_core/ledger/anchors.py). Roots are
 * compared with the hashes the entries carry, so this means something only once `verifyRecord` has passed; use
 * `verifyAll`, which runs both. Given the book's own state, an event list read from the wrong address or too short a
 * block range cannot pass.
 */
export function verifyAnchors(entries: readonly Entry[], anchored: readonly Anchored[], book?: BookState): string[] {
  const problems: string[] = [];
  if (book !== undefined) {
    if (anchored.length !== book.anchorCount) {
      problems.push(`the book holds ${book.anchorCount} anchors, ${anchored.length} were read`);
    }
    const last = anchored.at(-1)?.root ?? `0x${"00".repeat(32)}`;
    if (last.toLowerCase() !== book.lastRoot.toLowerCase())
      problems.push("the last anchor read is not the book's last root");
  }
  let expectedFrom = 0;
  let prev = `0x${"00".repeat(32)}`;
  anchored.forEach((a, i) => {
    if (a.index !== i) problems.push(`anchor ${i}: its index is ${a.index}`);
    if (a.fromRecord !== expectedFrom) problems.push(`anchor ${i}: starts at record ${a.fromRecord}`);
    if (a.prevRoot.toLowerCase() !== prev.toLowerCase())
      problems.push(`anchor ${i}: prevRoot is not the root before it`);
    const last = entries[a.toRecord];
    if (last === undefined) problems.push(`anchor ${i}: covers record ${a.toRecord}, the record was truncated`);
    else if (`0x${last.hash}` !== a.root.toLowerCase()) problems.push(`anchor ${i}: the root is not the record's hash`);
    expectedFrom = a.toRecord + 1;
    prev = a.root;
  });
  return problems;
}

/** The record and its anchors together: what the proof page runs on a downloaded record and the book's events. */
export async function verifyAll(
  text: string,
  anchored: readonly Anchored[],
  book: BookState,
  expectKey?: string,
): Promise<Verdict & { readonly anchorProblems: readonly string[] }> {
  let entries: Entry[];
  try {
    entries = parse(text);
  } catch (error) {
    const why = `the record cannot be read: ${error instanceof Error ? error.message : String(error)}`;
    return { ok: false, head: GENESIS_PREV, count: 0, brokenAt: 0, problems: [why], anchorProblems: [] };
  }
  const v = await verifyRecord(entries, expectKey);
  const anchorProblems = v.ok ? verifyAnchors(entries, anchored, book) : ["the record did not verify"];
  return { ...v, ok: v.ok && anchorProblems.length === 0, anchorProblems };
}

/** The tamper test: one byte of the file changed, at a place a visitor chooses, should fail verification. */
export function tamper(text: string, at: number): string {
  const i = Math.max(0, Math.min(text.length - 1, at));
  const c = text[i] === "0" ? "1" : "0";
  return text.slice(0, i) + c + text.slice(i + 1);
}
