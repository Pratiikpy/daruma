// The conversation: the pinned live card, the chat with its proposal cards, and what the agent is doing. Read-only
// until a change is approved with the owner's wallet: no wallet is asked for to see it (IDEAS 11).
import { Chat } from "../client/Chat";
import { LiveCardView } from "../client/LiveCardView";
import { TraceView } from "../client/Trace";
import { readPrefs } from "../server/prefs";

export const dynamic = "force-dynamic";

export default async function Home() {
  const { lang } = await readPrefs();
  const now = Math.floor(Date.now() / 1000);
  return (
    <main className="shell">
      <LiveCardView serverNow={now} lang={lang} pinned />
      <Chat pageLang={lang} />
      <TraceView lang={lang} serverNow={now} />
    </main>
  );
}
