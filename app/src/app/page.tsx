// The first screen: the live card, rendered on the server from the chain at the latest block, then kept live by the
// event stream. Read-only: no wallet is asked for to see it (IDEAS 11).
import { Chat } from "../client/Chat";
import { TraceView } from "../client/Trace";
import { LiveCardView } from "../client/LiveCardView";
import type { Wire } from "../client/useLiveCard";
import type { LiveCard } from "../lib/card";
import { live } from "../server/live";

export const dynamic = "force-dynamic";

function wire<T>(v: T): Wire<T> {
  return JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x))) as Wire<T>;
}

export default async function Home() {
  const l = live();
  const card: LiveCard | undefined = l.card ?? (await l.tick().catch(() => undefined));
  return (
    <main className="shell">
      <h1 className="dm-display">Daruma</h1>
      <LiveCardView
        initial={card ? wire(card) : null}
        seq={l.bus.head()}
        epoch={l.bus.epoch}
        serverNow={Math.floor(Date.now() / 1000)}
      />
      <Chat />
      <TraceView lang="en" serverNow={Math.floor(Date.now() / 1000)} />
    </main>
  );
}
