// Limits (PRODUCT 4.6, PRD C5, C6): the committed mandate checked against the vault, the form and the presets, the
import "./limits.css";
// vault and its agent key, stopping, the history of every version, and how the money stays the owner's. Read from the
// chain at the latest block on every visit; nothing is asked of a wallet to see it.
import { LimitsView } from "../../client/limits/LimitsView";
import type { Wire } from "../../client/useLiveCard";
import type { LimitsFacts } from "../../server/limits";
import { readLimits } from "../../server/limits";
import { live } from "../../server/live";
import { readPrefs } from "../../server/prefs";

export const dynamic = "force-dynamic";

function wire<T>(v: T): Wire<T> {
  return JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x))) as Wire<T>;
}

export default async function LimitsPage() {
  const { lang, theme } = await readPrefs();
  const l = live();
  const r = await readLimits(l.client, l.config.vault);
  const facts: Wire<LimitsFacts> | null = r.ok ? wire(r.facts) : r.last === null ? null : wire(r.last);
  return (
    <main className="shell limits">
      <LimitsView
        lang={lang}
        theme={theme}
        facts={facts}
        error={r.ok ? null : r.error}
        busyUntil={r.ok ? null : r.busyUntil}
        pending={!r.ok && r.pending}
        serverNow={Math.floor(Date.now() / 1000)}
      />
    </main>
  );
}
