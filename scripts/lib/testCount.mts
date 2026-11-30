/**
 * Every test in the repository, by kind (F5, PRD Q10): listed by its own runner (vitest's list, pytest's collection,
 * forge's list), never counted by hand, and classified by the rules below. The README's table of tests by kind is made
 * of fact markers the claims checker recomputes from `countTests`, so it is the count of what CI runs.
 *
 * Kinds, one per test, the first rule that applies:
 * - fault injection: the gateway's engine suite (`gateway/test/engine`), every crash point and RPC fault;
 * - live chain: reads HSK Chain itself (`test/live` in a package; a pytest test marked `live`);
 * - invariant: a Foundry `invariant_` function;
 * - property: a Foundry test that takes arguments (Foundry fuzzes them) and a Hypothesis test;
 * - fork: on a local fork of HSK Chain (a `*.fork.t.sol` file, a pytest test marked `fork`, the gateway's
 *   token-safety suite `gateway/test/sim`);
 * - unit: everything else.
 */

export const KINDS = ["unit", "property", "invariant", "fork", "fault", "live"] as const;
export type Kind = (typeof KINDS)[number];
export type Counts = Record<Kind | "total", number>;

/** A vitest suite: the package, the directory its script runs, and the kind every test in it is. */
export interface VitestSuite {
  readonly pkg: string;
  readonly dir: string | null;
  readonly kind: Kind;
}

/** The suites CI runs (`scripts/ci-local.mts` and each package's scripts), with their kinds. */
export const VITEST_SUITES: readonly VitestSuite[] = [
  { pkg: "app", dir: "test/unit", kind: "unit" },
  { pkg: "app", dir: "test/live", kind: "live" },
  { pkg: "gateway", dir: "test/unit", kind: "unit" },
  { pkg: "gateway", dir: "test/live", kind: "live" },
  { pkg: "gateway", dir: "test/engine", kind: "fault" },
  { pkg: "gateway", dir: "test/sim", kind: "fork" },
  { pkg: "packages/brand", dir: null, kind: "unit" },
  { pkg: "packages/verify", dir: null, kind: "unit" },
  { pkg: "packages/watch", dir: "test/unit", kind: "unit" },
  { pkg: "packages/watch", dir: "test/live", kind: "live" },
  { pkg: ".", dir: "scripts", kind: "unit" },
];

/** One pytest test as `core/scripts/list_tests.py` reports it. */
export interface PyTest {
  readonly id: string;
  readonly fork: boolean;
  readonly live: boolean;
  readonly property: boolean;
}

export function pyKind(t: PyTest): Kind {
  if (t.live) return "live";
  if (t.property) return "property";
  if (t.fork) return "fork";
  return "unit";
}

/** One forge test: its file, its name and whether its function takes arguments. */
export interface ForgeTest {
  readonly file: string;
  readonly name: string;
  readonly takesArguments: boolean;
}

export function forgeKind(t: ForgeTest): Kind {
  if (t.name.startsWith("invariant")) return "invariant";
  if (t.takesArguments) return "property";
  if (/\.fork\.t\.sol$/.test(t.file)) return "fork";
  return "unit";
}

/** The names of the test functions in a Solidity source that take arguments. */
export function solidityTestsWithArguments(source: string): Set<string> {
  const out = new Set<string>();
  for (const m of source.matchAll(/function\s+((?:test|invariant)\w*)\s*\(([^)]*)\)/g)) {
    if ((m[2] ?? "").trim() !== "") out.add(m[1] ?? "");
  }
  return out;
}

export function emptyCounts(): Counts {
  return { unit: 0, property: 0, invariant: 0, fork: 0, fault: 0, live: 0, total: 0 };
}

export function tally(kinds: Iterable<Kind>): Counts {
  const c = emptyCounts();
  for (const k of kinds) {
    c[k] += 1;
    c.total += 1;
  }
  return c;
}

export function add(a: Counts, b: Counts): Counts {
  const c = emptyCounts();
  for (const k of [...KINDS, "total"] as const) c[k] = a[k] + b[k];
  return c;
}

/** What the counter needs from the machine. */
export interface CountDeps {
  /** Run a command in a directory; its standard output, or a thrown error naming the failure. */
  run(cmd: string, args: readonly string[], cwd: string): string;
  read(path: string): string;
  root: string;
}

/** Every test in the repository, by kind. */
export function countTests(d: CountDeps): Counts {
  const kinds: Kind[] = [];
  for (const s of VITEST_SUITES) {
    const cwd = `${d.root}/${s.pkg}`;
    const listed = JSON.parse(d.run("npx", ["vitest", "list", "--json", ...(s.dir ? ["--dir", s.dir] : [])], cwd)) as {
      name: string;
    }[];
    for (let i = 0; i < listed.length; i += 1) kinds.push(s.kind);
  }
  const py = JSON.parse(
    d.run("uv", ["run", "--frozen", "python", "scripts/list_tests.py"], `${d.root}/core`),
  ) as PyTest[];
  for (const t of py) kinds.push(pyKind(t));
  const forge = JSON.parse(d.run("forge", ["test", "--list", "--json"], `${d.root}/contracts`)) as Record<
    string,
    Record<string, string[]>
  >;
  for (const [file, contracts] of Object.entries(forge)) {
    const withArgs = solidityTestsWithArguments(d.read(`${d.root}/contracts/${file}`));
    for (const names of Object.values(contracts)) {
      for (const name of names) kinds.push(forgeKind({ file, name, takesArguments: withArgs.has(name) }));
    }
  }
  return tally(kinds);
}
