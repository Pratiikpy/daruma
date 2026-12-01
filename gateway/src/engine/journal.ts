// The transaction engine's journal: every intent, every signed attempt, every inclusion seen, every fill, every
// state change, in SQLite with WAL and synchronous=FULL, so what is on disk is what happened. Writes that change an
// intent run in one transaction that also checks this process still holds the key's lease (its fencing token), so a
// process that lost the lease cannot write (research/harvest/CHAIN_LAYER_SPEC.md 8.3 and 8.5).
import { DatabaseSync } from "node:sqlite";

export type IntentState =
  | "PLANNED"
  | "VERIFIED"
  | "SIMULATED"
  | "NONCE_ASSIGNED"
  | "SIGNED"
  | "BROADCAST"
  | "PENDING"
  | "INCLUDED"
  | "INCLUDED_REVERTED"
  | "SAFE"
  | "FINAL"
  | "FINAL_REVERTED"
  | "REJECTED"
  | "EXPIRED_UNSENT"
  | "CANCELLING"
  | "CANCELLED"
  | "UNKNOWN"
  | "CONFLICT";

/** States nothing more can happen to. CONFLICT is not one: it halts the engine, and a late receipt of ours can still
 *  resolve it. */
export const TERMINAL: ReadonlySet<IntentState> = new Set([
  "FINAL",
  "FINAL_REVERTED",
  "REJECTED",
  "EXPIRED_UNSENT",
  "CANCELLED",
]);

export type AttemptState = "SIGNED" | "BROADCAST" | "SEEN" | "MINED" | "SUPERSEDED" | "DROPPED";

export interface IntentRow {
  readonly intent_id: string;
  readonly approval_id: string;
  readonly body_hash: string;
  readonly kind: string;
  readonly chain_id: number;
  readonly from_addr: string;
  readonly to_addr: string;
  readonly data: string;
  readonly value_wei: string;
  readonly terms_json: string;
  readonly fee_ceiling_wei: string;
  readonly deadline_unix: number;
  readonly nonce: number | null;
  readonly state: IntentState;
  readonly state_reason: string | null;
  readonly included_attempt_id: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface AttemptRow {
  readonly attempt_id: string;
  readonly intent_id: string;
  readonly seq: number;
  readonly tx_hash: string;
  readonly raw_tx: string;
  readonly max_fee_wei: string;
  readonly max_priority_wei: string;
  readonly gas_limit: number;
  readonly is_cancel: number;
  readonly state: AttemptState;
  readonly first_broadcast_at: number | null;
  readonly last_broadcast_at: number | null;
  readonly broadcast_count: number;
  /** The head block when this attempt was first and last sent: timing survives a restart. */
  readonly first_broadcast_block: number | null;
  readonly last_broadcast_block: number | null;
}

export interface InclusionRow {
  readonly attempt_id: string;
  readonly block_number: number;
  readonly block_hash: string;
  readonly tx_index: number;
  readonly status: number;
  readonly gas_used: string;
  readonly effective_gas_price: string;
  readonly l1_fee: string;
  readonly observed_at: number;
  readonly canonical: number;
}

export interface FillRow {
  readonly intent_id: string;
  readonly tx_hash: string;
  readonly block_hash: string;
  readonly amount_in: string;
  readonly amount_out: string;
  readonly sources_json: string;
  readonly verdict: string;
}

export interface EventRow {
  readonly seq: number;
  readonly type: string;
  readonly payload: string;
  readonly at: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS intents (
  intent_id TEXT PRIMARY KEY,
  approval_id TEXT NOT NULL UNIQUE,
  body_hash TEXT NOT NULL,
  kind TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  from_addr TEXT NOT NULL,
  to_addr TEXT NOT NULL,
  data TEXT NOT NULL,
  value_wei TEXT NOT NULL,
  terms_json TEXT NOT NULL,
  fee_ceiling_wei TEXT NOT NULL,
  deadline_unix INTEGER NOT NULL,
  nonce INTEGER,
  state TEXT NOT NULL,
  state_reason TEXT,
  included_attempt_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS one_nonce_per_key ON intents(chain_id, from_addr, nonce) WHERE nonce IS NOT NULL;
CREATE TABLE IF NOT EXISTS attempts (
  attempt_id TEXT PRIMARY KEY,
  intent_id TEXT NOT NULL REFERENCES intents(intent_id),
  seq INTEGER NOT NULL,
  tx_hash TEXT NOT NULL UNIQUE,
  raw_tx TEXT NOT NULL,
  max_fee_wei TEXT NOT NULL,
  max_priority_wei TEXT NOT NULL,
  gas_limit INTEGER NOT NULL,
  is_cancel INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL,
  first_broadcast_at INTEGER,
  last_broadcast_at INTEGER,
  broadcast_count INTEGER NOT NULL DEFAULT 0,
  first_broadcast_block INTEGER,
  last_broadcast_block INTEGER,
  UNIQUE (intent_id, seq)
);
CREATE TABLE IF NOT EXISTS inclusions (
  attempt_id TEXT NOT NULL,
  block_number INTEGER NOT NULL,
  block_hash TEXT NOT NULL,
  tx_index INTEGER NOT NULL,
  status INTEGER NOT NULL,
  gas_used TEXT NOT NULL,
  effective_gas_price TEXT NOT NULL,
  l1_fee TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  canonical INTEGER NOT NULL,
  PRIMARY KEY (attempt_id, block_hash)
);
CREATE TABLE IF NOT EXISTS fills (
  intent_id TEXT PRIMARY KEY,
  tx_hash TEXT NOT NULL,
  block_hash TEXT NOT NULL,
  amount_in TEXT NOT NULL,
  amount_out TEXT NOT NULL,
  sources_json TEXT NOT NULL,
  verdict TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS transitions (
  intent_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  from_state TEXT,
  to_state TEXT NOT NULL,
  reason TEXT,
  evidence_json TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (intent_id, seq)
);
CREATE TABLE IF NOT EXISTS lease (key TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL, fencing_token INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS flags (key TEXT PRIMARY KEY, value TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rules (rule_id TEXT PRIMARY KEY, rule_json TEXT NOT NULL, signature TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
`;

export interface RuleRow {
  readonly rule_id: string;
  readonly rule_json: string;
  readonly signature: string;
  readonly text: string;
  readonly at: number;
}

export class LeaseLostError extends Error {
  constructor(key: string) {
    super(`LEASE_NOT_HELD: this process no longer holds the lease for ${key}`);
  }
}

/** A transition from a state the intent is no longer in: another step moved it first, and this one must not. */
export class StaleStateError extends Error {
  constructor(id: string, expected: readonly IntentState[], actual: IntentState) {
    super(`STALE_STATE: intent ${id} is ${actual}, not ${expected.join(" or ")}`);
  }
}

export class IdempotencyConflictError extends Error {
  constructor(approvalId: string) {
    super(`IDEMPOTENCY_CONFLICT: approval ${approvalId} was used with a different body`);
  }
}

export type NewIntent = Omit<
  IntentRow,
  "nonce" | "state" | "state_reason" | "included_attempt_id" | "created_at" | "updated_at"
>;

/** Hooks a test can use to stop the process between steps (the K1 to K10 crash points). */
export type CrashPoint = (name: string) => void;

export class Journal {
  readonly db: DatabaseSync;
  private token: number | null = null;

  constructor(
    path: string,
    readonly leaseKey: string,
    readonly owner: string,
    private readonly now: () => number = Date.now,
  ) {
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
    );
    const check = this.db.prepare("PRAGMA integrity_check").get() as { integrity_check: string } | undefined;
    if (check?.integrity_check !== "ok")
      throw new Error(`HALTED: journal integrity check failed (${check?.integrity_check ?? "no answer"})`);
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // ------------------------------------------------------------------------------------------------ lease

  /** Take or renew the lease; returns the fencing token, or null when another live owner holds it. */
  acquireLease(ttlMs: number): number | null {
    return this.tx(() => {
      const t = this.now();
      const row = this.db
        .prepare("SELECT owner, expires_at, fencing_token FROM lease WHERE key = ?")
        .get(this.leaseKey) as { owner: string; expires_at: number; fencing_token: number } | undefined;
      if (row === undefined) {
        this.db
          .prepare("INSERT INTO lease (key, owner, expires_at, fencing_token) VALUES (?, ?, ?, 1)")
          .run(this.leaseKey, this.owner, t + ttlMs);
        this.token = 1;
        return 1;
      }
      if (row.owner === this.owner && row.fencing_token === this.token) {
        this.db.prepare("UPDATE lease SET expires_at = ? WHERE key = ?").run(t + ttlMs, this.leaseKey);
        return row.fencing_token;
      }
      // a live lease stands, whoever asks: a restarted process waits out its predecessor's lease (each process has
      // its own owner id, so a second one on the same host is kept out the same way)
      if (row.expires_at > t) return null;
      const next = row.fencing_token + 1;
      this.db
        .prepare("UPDATE lease SET owner = ?, expires_at = ?, fencing_token = ? WHERE key = ?")
        .run(this.owner, t + ttlMs, next, this.leaseKey);
      this.token = next;
      return next;
    });
  }

  /** Who holds the lease now, read only: this process, another one (until when), or nobody. */
  leaseHolder(): { readonly holder: "self" | "other" | "none"; readonly expiresAt: number | null } {
    const row = this.db
      .prepare("SELECT owner, expires_at, fencing_token FROM lease WHERE key = ?")
      .get(this.leaseKey) as { owner: string; expires_at: number; fencing_token: number } | undefined;
    if (row === undefined || row.expires_at <= this.now()) return { holder: "none", expiresAt: null };
    const self = row.owner === this.owner && row.fencing_token === this.token;
    return { holder: self ? "self" : "other", expiresAt: row.expires_at };
  }

  /** Give the lease up on a clean stop, so a process started after this one need not wait out its time. */
  releaseLease(): void {
    if (this.token === null) return;
    this.tx(() => {
      this.db
        .prepare("UPDATE lease SET expires_at = 0 WHERE key = ? AND owner = ? AND fencing_token = ?")
        .run(this.leaseKey, this.owner, this.token);
    });
    this.token = null;
  }

  /** Throw unless this process still holds the lease with its token. Called inside every writing transaction. */
  private assertLease(): void {
    const row = this.db
      .prepare("SELECT owner, expires_at, fencing_token FROM lease WHERE key = ?")
      .get(this.leaseKey) as { owner: string; expires_at: number; fencing_token: number } | undefined;
    if (
      row === undefined ||
      row.owner !== this.owner ||
      row.fencing_token !== this.token ||
      row.expires_at <= this.now()
    ) {
      throw new LeaseLostError(this.leaseKey);
    }
  }

  // ------------------------------------------------------------------------------------------------ transactions

  /** Run `body` in one SQLite transaction; roll back on any throw. */
  tx<T>(body: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = body();
      this.db.exec("COMMIT");
      return r;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** A writing transaction that first checks the lease. */
  write<T>(body: () => T): T {
    return this.tx(() => {
      this.assertLease();
      return body();
    });
  }

  // ------------------------------------------------------------------------------------------------ intents

  /**
   * Insert an intent, exclusively by approval id. The same approval with the same body returns the existing intent;
   * with a different body it is refused.
   */
  insertIntent(i: NewIntent): { intent: IntentRow; created: boolean } {
    return this.write(() => {
      const existing = this.db.prepare("SELECT * FROM intents WHERE approval_id = ?").get(i.approval_id) as
        | IntentRow
        | undefined;
      if (existing !== undefined) {
        if (existing.body_hash !== i.body_hash) throw new IdempotencyConflictError(i.approval_id);
        return { intent: existing, created: false };
      }
      const t = this.now();
      this.db
        .prepare(
          `INSERT INTO intents (intent_id, approval_id, body_hash, kind, chain_id, from_addr, to_addr, data, value_wei,
           terms_json, fee_ceiling_wei, deadline_unix, nonce, state, state_reason, included_attempt_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'PLANNED', NULL, NULL, ?, ?)`,
        )
        .run(
          i.intent_id,
          i.approval_id,
          i.body_hash,
          i.kind,
          i.chain_id,
          i.from_addr,
          i.to_addr,
          i.data,
          i.value_wei,
          i.terms_json,
          i.fee_ceiling_wei,
          i.deadline_unix,
          t,
          t,
        );
      this.appendTransition(i.intent_id, null, "PLANNED", "created", {});
      return { intent: this.intent(i.intent_id) as IntentRow, created: true };
    });
  }

  intent(id: string): IntentRow | undefined {
    return this.db.prepare("SELECT * FROM intents WHERE intent_id = ?").get(id) as IntentRow | undefined;
  }

  intents(filter: { state?: IntentState; since?: number } = {}): IntentRow[] {
    if (filter.state !== undefined) {
      return this.db
        .prepare("SELECT * FROM intents WHERE state = ? AND updated_at >= ? ORDER BY created_at")
        .all(filter.state, filter.since ?? 0) as unknown as IntentRow[];
    }
    return this.db
      .prepare("SELECT * FROM intents WHERE updated_at >= ? ORDER BY created_at")
      .all(filter.since ?? 0) as unknown as IntentRow[];
  }

  /** Intents with a nonce whose fate is not settled: the ones resolution must look at every head. */
  unsettled(chainId: number, from: string): IntentRow[] {
    return this.db
      .prepare(
        `SELECT * FROM intents WHERE chain_id = ? AND lower(from_addr) = lower(?) AND state NOT IN
         ('FINAL','FINAL_REVERTED','REJECTED','EXPIRED_UNSENT','CANCELLED') ORDER BY created_at`,
      )
      .all(chainId, from) as unknown as IntentRow[];
  }

  /** The highest nonce the journal has given this key, or -1. */
  highestNonce(chainId: number, from: string): number {
    const row = this.db
      .prepare("SELECT MAX(nonce) AS n FROM intents WHERE chain_id = ? AND lower(from_addr) = lower(?)")
      .get(chainId, from) as { n: number | null } | undefined;
    return row?.n ?? -1;
  }

  /**
   * Move an intent from one of the `expected` states to `to`, with optional field changes, recording the transition
   * and an event. If the intent is no longer in an expected state (a cancel, or another step, moved it first), nothing
   * is written and StaleStateError is thrown: no step can undo another's decision.
   */
  transition(
    id: string,
    expected: IntentState | readonly IntentState[],
    to: IntentState,
    reason: string,
    evidence: Record<string, unknown> = {},
    set: Partial<Pick<IntentRow, "nonce" | "included_attempt_id">> = {},
  ): IntentRow {
    return this.write(() => this.transitionInTx(id, expected, to, reason, evidence, set));
  }

  private transitionInTx(
    id: string,
    expected: IntentState | readonly IntentState[],
    to: IntentState,
    reason: string,
    evidence: Record<string, unknown>,
    set: Partial<Pick<IntentRow, "nonce" | "included_attempt_id">>,
  ): IntentRow {
    const cur = this.intent(id);
    if (cur === undefined) throw new Error(`no intent ${id}`);
    const allowed: readonly IntentState[] = typeof expected === "string" ? [expected] : expected;
    if (!allowed.includes(cur.state)) throw new StaleStateError(id, allowed, cur.state);
    if (set.nonce !== undefined && cur.nonce !== null && cur.nonce !== set.nonce) {
      throw new Error(`intent ${id} already holds nonce ${cur.nonce}`);
    }
    const t = this.now();
    const changed = this.db
      .prepare(
        "UPDATE intents SET state = ?, state_reason = ?, nonce = COALESCE(?, nonce), included_attempt_id = ?, updated_at = ? WHERE intent_id = ? AND state = ?",
      )
      .run(
        to,
        reason,
        set.nonce ?? null,
        set.included_attempt_id === undefined ? cur.included_attempt_id : set.included_attempt_id,
        t,
        id,
        cur.state,
      );
    if (Number(changed.changes) !== 1) throw new StaleStateError(id, allowed, cur.state);
    this.appendTransition(id, cur.state, to, reason, evidence);
    return this.intent(id) as IntentRow;
  }

  private appendTransition(
    id: string,
    from: IntentState | null,
    to: IntentState,
    reason: string,
    evidence: Record<string, unknown>,
  ): void {
    const seq = (this.db.prepare("SELECT COUNT(*) AS c FROM transitions WHERE intent_id = ?").get(id) as { c: number })
      .c;
    const t = this.now();
    const ev = JSON.stringify(evidence, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
    this.db
      .prepare(
        "INSERT INTO transitions (intent_id, seq, from_state, to_state, reason, evidence_json, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(id, seq, from, to, reason, ev, t);
    this.db
      .prepare("INSERT INTO events (type, payload, at) VALUES ('intent.state', ?, ?)")
      .run(JSON.stringify({ intentId: id, seq, from, to, reason, evidence: JSON.parse(ev) as unknown }), t);
  }

  transitions(id: string): {
    seq: number;
    from_state: string | null;
    to_state: string;
    reason: string | null;
    evidence_json: string | null;
    at: number;
  }[] {
    return this.db
      .prepare(
        "SELECT seq, from_state, to_state, reason, evidence_json, at FROM transitions WHERE intent_id = ? ORDER BY seq",
      )
      .all(id) as never;
  }

  // ------------------------------------------------------------------------------------------------ attempts

  /**
   * Record a signed transaction before it is ever broadcast (I2), and, when `move` is given, the intent's state change
   * in the same database transaction: a crash can never leave a stored attempt with its intent still unsigned.
   */
  insertAttempt(
    a: Omit<
      AttemptRow,
      | "state"
      | "first_broadcast_at"
      | "last_broadcast_at"
      | "broadcast_count"
      | "first_broadcast_block"
      | "last_broadcast_block"
    >,
    move?: {
      expected: IntentState | readonly IntentState[];
      to: IntentState;
      reason: string;
      evidence?: Record<string, unknown>;
    },
  ): AttemptRow {
    return this.write(() => {
      this.db
        .prepare(
          `INSERT INTO attempts (attempt_id, intent_id, seq, tx_hash, raw_tx, max_fee_wei, max_priority_wei, gas_limit, is_cancel, state, broadcast_count)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'SIGNED', 0)`,
        )
        .run(
          a.attempt_id,
          a.intent_id,
          a.seq,
          a.tx_hash,
          a.raw_tx,
          a.max_fee_wei,
          a.max_priority_wei,
          a.gas_limit,
          a.is_cancel,
        );
      this.db.prepare("INSERT INTO events (type, payload, at) VALUES ('attempt.signed', ?, ?)").run(
        JSON.stringify({
          intentId: a.intent_id,
          attemptId: a.attempt_id,
          seq: a.seq,
          txHash: a.tx_hash,
          isCancel: a.is_cancel === 1,
        }),
        this.now(),
      );
      if (move !== undefined)
        this.transitionInTx(a.intent_id, move.expected, move.to, move.reason, move.evidence ?? {}, {});
      return this.attempt(a.attempt_id) as AttemptRow;
    });
  }

  attempt(id: string): AttemptRow | undefined {
    return this.db.prepare("SELECT * FROM attempts WHERE attempt_id = ?").get(id) as AttemptRow | undefined;
  }

  attempts(intentId: string): AttemptRow[] {
    return this.db
      .prepare("SELECT * FROM attempts WHERE intent_id = ? ORDER BY seq")
      .all(intentId) as unknown as AttemptRow[];
  }

  markBroadcast(attemptId: string, headBlock: bigint): void {
    this.write(() => {
      const t = this.now();
      const b = Number(headBlock);
      this.db
        .prepare(
          `UPDATE attempts SET state = CASE WHEN state IN ('SIGNED','DROPPED') THEN 'BROADCAST' ELSE state END,
           first_broadcast_at = COALESCE(first_broadcast_at, ?), last_broadcast_at = ?, broadcast_count = broadcast_count + 1,
           first_broadcast_block = COALESCE(first_broadcast_block, ?), last_broadcast_block = ? WHERE attempt_id = ?`,
        )
        .run(t, t, b, b, attemptId);
    });
  }

  setAttemptState(attemptId: string, state: AttemptState): void {
    this.write(() => {
      this.db.prepare("UPDATE attempts SET state = ? WHERE attempt_id = ?").run(state, attemptId);
    });
  }

  // ------------------------------------------------------------------------------------------------ inclusions and fills

  recordInclusion(r: Omit<InclusionRow, "observed_at" | "canonical">): void {
    this.write(() => {
      this.db
        .prepare(
          `INSERT INTO inclusions (attempt_id, block_number, block_hash, tx_index, status, gas_used, effective_gas_price, l1_fee, observed_at, canonical)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
           ON CONFLICT (attempt_id, block_hash) DO UPDATE SET canonical = 1, observed_at = excluded.observed_at`,
        )
        .run(
          r.attempt_id,
          r.block_number,
          r.block_hash,
          r.tx_index,
          r.status,
          r.gas_used,
          r.effective_gas_price,
          r.l1_fee,
          this.now(),
        );
    });
  }

  markNonCanonical(attemptId: string, blockHash: string): void {
    this.write(() => {
      this.db
        .prepare("UPDATE inclusions SET canonical = 0 WHERE attempt_id = ? AND block_hash = ?")
        .run(attemptId, blockHash);
    });
  }

  canonicalInclusion(attemptId: string): InclusionRow | undefined {
    return this.db
      .prepare("SELECT * FROM inclusions WHERE attempt_id = ? AND canonical = 1 ORDER BY observed_at DESC LIMIT 1")
      .get(attemptId) as InclusionRow | undefined;
  }

  recordFill(f: FillRow): void {
    this.write(() => {
      this.db
        .prepare(
          `INSERT INTO fills (intent_id, tx_hash, block_hash, amount_in, amount_out, sources_json, verdict) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (intent_id) DO UPDATE SET tx_hash = excluded.tx_hash, block_hash = excluded.block_hash, amount_in = excluded.amount_in,
           amount_out = excluded.amount_out, sources_json = excluded.sources_json, verdict = excluded.verdict`,
        )
        .run(f.intent_id, f.tx_hash, f.block_hash, f.amount_in, f.amount_out, f.sources_json, f.verdict);
      this.db
        .prepare("INSERT INTO events (type, payload, at) VALUES ('fill', ?, ?)")
        .run(JSON.stringify(f), this.now());
    });
  }

  /** Drop a fill whose block left the canonical chain; it is booked again only from the new inclusion. */
  deleteFill(intentId: string): void {
    this.write(() => {
      this.db.prepare("DELETE FROM fills WHERE intent_id = ?").run(intentId);
      this.db
        .prepare("INSERT INTO events (type, payload, at) VALUES ('fill.orphaned', ?, ?)")
        .run(JSON.stringify({ intentId }), this.now());
    });
  }

  fill(intentId: string): FillRow | undefined {
    return this.db.prepare("SELECT * FROM fills WHERE intent_id = ?").get(intentId) as FillRow | undefined;
  }

  fills(): FillRow[] {
    return this.db.prepare("SELECT * FROM fills ORDER BY rowid").all() as unknown as FillRow[];
  }

  // ------------------------------------------------------------------------------------------------ events and flags

  event(type: string, payload: Record<string, unknown>): void {
    this.tx(() => {
      this.db.prepare("INSERT INTO events (type, payload, at) VALUES (?, ?, ?)").run(
        type,
        JSON.stringify(payload, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
        this.now(),
      );
    });
  }

  eventsSince(seq: number, limit = 500): EventRow[] {
    return this.db
      .prepare("SELECT seq, type, payload, at FROM events WHERE seq > ? ORDER BY seq LIMIT ?")
      .all(seq, limit) as unknown as EventRow[];
  }

  setFlag(key: string, value: string): void {
    this.tx(() => {
      this.db
        .prepare(
          "INSERT INTO flags (key, value, at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, at = excluded.at",
        )
        .run(key, value, this.now());
    });
  }

  flag(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM flags WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }

  // ------------------------------------------------------------------------------------------------ owner's rules

  /** Keep an owner's signed rule (HUMAN 14) by its id, the vault's EIP-712 digest; the same rule twice is one. */
  putRule(ruleId: string, ruleJson: string, signature: string, text: string): void {
    this.tx(() => {
      this.db
        .prepare("INSERT OR IGNORE INTO rules (rule_id, rule_json, signature, text, at) VALUES (?, ?, ?, ?, ?)")
        .run(ruleId.toLowerCase(), ruleJson, signature.toLowerCase(), text, this.now());
    });
  }

  rules(): RuleRow[] {
    return this.db.prepare("SELECT * FROM rules ORDER BY at, rule_id").all() as unknown as RuleRow[];
  }

  clearFlag(key: string): void {
    this.tx(() => {
      this.db.prepare("DELETE FROM flags WHERE key = ?").run(key);
    });
  }
}
