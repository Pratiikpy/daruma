// The conversation: the pinned live card, the chat with its proposal cards, and what the agent is doing. Read-only
// until a change is approved with the owner's wallet: no wallet is asked for to see it (IDEAS 11). `?q=` fills the
// composer from a question chosen on the landing page, without sending it.
import { Chat } from "../../client/Chat";
import { LiveCardView } from "../../client/LiveCardView";
import { TraceView } from "../../client/Trace";
import { cookies } from "next/headers";
import { readPrefs } from "../../server/prefs";
import { FOLD_COOKIE } from "../../client/foldCookie";

export const dynamic = "force-dynamic";

export default async function ChatPage({ searchParams }: { searchParams: Promise<{ q?: string | string[] }> }) {
  const { lang } = await readPrefs();
  const { q } = await searchParams;
  const initial = typeof q === "string" ? q.slice(0, 280) : "";
  const now = Math.floor(Date.now() / 1000);
  const fold = (await cookies()).get(FOLD_COOKIE)?.value;
  return (
    <main className="shell">
      {/* the page's name for screen readers and heading navigation; on screen the pinned card leads */}
      <h1 className="sr-only">{lang === "en" ? "Chat with Daruma" : "Daruma와 대화"}</h1>
      <LiveCardView
        serverNow={now}
        lang={lang}
        pinned
        initialFold={fold === "1" ? true : fold === "0" ? false : undefined}
      />
      <Chat pageLang={lang} initial={initial} />
      <TraceView lang={lang} serverNow={now} />
    </main>
  );
}
