/**
 * Every command Daruma publishes for checking its work (PRD V12): the screens take theirs from here, and
 * `scripts/commands-check.mts` runs each one in CI on the committed evidence and fails on any published command that is
 * not listed here. Each is written as it runs from the root of a copy of the repository, with the core's own
 * environment (`uv run --project core`), so the paths in it are the repository's.
 */

/** How the core's Python is run from the repository's root. */
const CORE = "uv run --project core python -m";

/** The file the site's `/api/record` serves: the agent's day files joined, as the core wrote them. */
export const RECORD_FILE = "daruma-record.jsonl";

export interface Command {
  /** Short and stable: what the CI step names. */
  readonly id: string;
  /** What the published form of this command looks like, its arguments aside. */
  readonly pattern: RegExp;
  /** Where it is published. */
  readonly where: readonly string[];
  /** The function a screen writes it with; a command published only in the documents has none. */
  readonly builder?: string;
}

export interface Excluded {
  readonly pattern: RegExp;
  readonly why: string;
  readonly where: readonly string[];
}

/** The proof screen's twin: recomputed from the recorded frames and compared with the published view. */
export const twinCommand = (seeds: number): string => `${CORE} daruma_core.analysis twin --seeds ${seeds} --check`;

/** The desk's spread watch: every figure for one recorded frame. */
export const spreadCommand = (atMs: number): string => `${CORE} daruma_core.execution evidence/raw/177 --at ${atMs}`;

/** A decision's ruling, ruled again from the downloaded record: the ruling at entry `seq` of the record. */
export const replayCommand = (seq: number): string => `${CORE} daruma_core.ledger replay ${RECORD_FILE} --seq ${seq}`;

/** Where a record's anchors are read: a public RPC, the vault, and the block the vault was deployed in. */
export interface AnchorSource {
  readonly rpc: string;
  readonly vault: string;
  readonly fromBlock: bigint;
}

/**
 * The downloaded record's hash chain and every signature; with `at`, also the anchors the vault's own book holds on
 * chain and the record's binding to that chain and vault, which is what shows the record is this agent's and not a
 * well-formed forgery (F7 security review, M5). Without `at` the verifier says the signer was not checked.
 */
export const verifyRecordCommand = (at?: AnchorSource): string =>
  `${CORE} daruma_core.ledger verify ${RECORD_FILE}` +
  (at === undefined ? "" : ` --rpc ${at.rpc} --vault ${at.vault} --from-block ${at.fromBlock.toString()}`);

/** What each of the vault's decisions cost in gas, from its transactions' receipts (F9, PRD Q8). */
export const gasCommand = (at: AnchorSource): string =>
  `${CORE} daruma_core.analysis gas --rpc ${at.rpc} --vault ${at.vault} --from-block ${at.fromBlock.toString()}`;

/** A deployment's contracts, wiring and listings against its manifest and the chain. */
export const deployCheckCommand = (manifests: readonly string[]): string =>
  `${CORE} daruma_core.deploy.check ${manifests.join(" ")}`;

/** Every claim in `docs/claims.md` against its evidence. */
export const claimsCommand = (): string => "pnpm claims:check";

const MS = "\\d{13}";
/** An RPC a published command may name: a public https endpoint, or paper mode's node on the visitor's own machine. */
const RPC = String.raw`(?:https://[^ ]+|http://127\.0\.0\.1:\d+)`;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const exact = (s: string) => new RegExp(`^${s}$`);

export const COMMANDS: readonly Command[] = [
  {
    id: "twin",
    builder: "twinCommand",
    pattern: exact(`${esc(CORE)} daruma_core\\.analysis twin --seeds \\d+ --check`),
    where: ["the proof screen: Did the limits earn their keep?"],
  },
  {
    id: "spread",
    builder: "spreadCommand",
    pattern: exact(`${esc(CORE)} daruma_core\\.execution evidence/raw/177 --at ${MS}`),
    where: ["the desk: the spread watch"],
  },
  {
    id: "replay",
    builder: "replayCommand",
    pattern: exact(`${esc(CORE)} daruma_core\\.ledger replay ${esc(RECORD_FILE)} --seq \\d+`),
    where: ["a decision's page: the ruling"],
  },
  {
    id: "verify-record",
    builder: "verifyRecordCommand",
    pattern: exact(
      `${esc(CORE)} daruma_core\\.ledger verify ${esc(RECORD_FILE)}( --rpc ${RPC} --vault 0x[0-9a-fA-F]{40} --from-block \\d+)?`,
    ),
    where: ["a decision's page: the record"],
  },
  {
    id: "gas",
    builder: "gasCommand",
    pattern: exact(`${esc(CORE)} daruma_core\\.analysis gas --rpc ${RPC} --vault 0x[0-9a-fA-F]{40} --from-block \\d+`),
    where: ["the proof screen: What a decision costs"],
  },
  {
    id: "deploy-check",
    pattern: exact(`${esc(CORE)} daruma_core\\.deploy\\.check( deployments/\\d+\\.json)+`),
    where: ["docs/DEPLOY.md"],
  },
  { id: "claims", pattern: exact("pnpm claims:check"), where: ["README.md", "README.ko.md", "docs/*.md"] },
];

/** Published commands that are not checks, and why CI does not run them. */
export const EXCLUDED: readonly Excluded[] = [
  {
    pattern: /^pnpm install$/,
    why: "setting up a copy of the repository: CI runs it (with --frozen-lockfile) before every check",
    where: ["README.md", "README.ko.md"],
  },
  {
    pattern: /^pnpm commands:check$/,
    why: "this check itself: it finds and runs every other published command, so it cannot run itself",
    where: ["docs/claims.md"],
  },
  {
    pattern: /^pnpm ci:local$/,
    why: "every check CI runs, in one command: CI runs exactly this, so a separate run here would repeat it",
    where: ["README.md", "README.ko.md"],
  },
  {
    pattern: /^uv run --project core python -m daruma_core\.paper start$/,
    why: "starts paper mode's services and leaves them running: a product to use, not a check that ends with a verdict",
    where: ["README.md", "README.ko.md"],
  },
  {
    pattern: /^uv run --project core python -m daruma_core\.deploy (testnet|mainnet)\b/,
    why: "the operator's deploy: it needs the deployer's key and spends funds, so it is no check a visitor runs",
    where: ["docs/DEPLOY.md"],
  },
  {
    pattern: /^pnpm --filter @daruma\/gateway clear-halt --journal <journal\.sqlite> --by <your name>$/,
    why: "the operator lifting a safety halt on the gateway's machine: it changes the journal, so it is no check a visitor runs",
    where: ["docs/DEPLOY.md"],
  },
];

/** The registered command a published one is, or null. */
export const registered = (published: string): Command | null =>
  COMMANDS.find((c) => c.pattern.test(published.trim())) ?? null;

/** The exclusion a published command falls under, or null. */
export const excluded = (published: string): Excluded | null =>
  EXCLUDED.find((e) => e.pattern.test(published.trim())) ?? null;
