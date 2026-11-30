// The desk (PRODUCT 4.4; PRD D1, P6): six tiles, positions with Close, the risk panel and its protections, the spread
// watch and the decisions feed. Read from the chain at the latest block, the signed record and the recorder's view;
// nothing is asked of a wallet to see it.
import "../limits/limits.css";
import "./desk.css";
import { DeskView } from "../../client/desk/DeskView";
import type { Wire } from "../../client/useLiveCard";
import { readDesk, SPREAD_STALE_MS, type DeskFacts } from "../../server/desk";
import { live } from "../../server/live";
import { readPrefs } from "../../server/prefs";

export const dynamic = "force-dynamic";

function wire<T>(v: T): Wire<T> {
  return JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x))) as Wire<T>;
}

export default async function DeskPage() {
  const { lang, theme } = await readPrefs();
  const l = live();
  const r = await readDesk(l.client, l.config.vault);
  const facts: Wire<DeskFacts> | null = r.ok ? wire(r.facts) : r.last === null ? null : wire(r.last);
  return (
    <main className="shell limits desk">
      <DeskView
        lang={lang}
        theme={theme}
        facts={facts}
        error={r.ok ? null : r.error}
        busyUntil={r.ok ? null : r.busyUntil}
        pending={!r.ok && r.pending}
        serverNow={Math.floor(Date.now() / 1000)}
        spreadStaleMs={SPREAD_STALE_MS}
      />
    </main>
  );
}
