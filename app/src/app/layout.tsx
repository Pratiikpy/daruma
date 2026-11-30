import type { Metadata, Viewport } from "next";
import Link from "next/link";
import { DM_Mono, Noto_Sans_KR, Noto_Serif_KR, Shippori_Mincho, Zen_Kaku_Gothic_New } from "next/font/google";
import type { ReactNode } from "react";
import "@daruma/brand/brand.css";
import "./app.css";
import { LiveProvider } from "../client/LiveProvider";
import { Nav } from "../client/Nav";
import { Prefs } from "../client/Prefs";
import { StatusStrip } from "../client/StatusStrip";
import type { Wire } from "../client/useLiveCard";
import type { LiveCard } from "../lib/card";
import { live } from "../server/live";
import { readPrefs } from "../server/prefs";
import { readPaperSync } from "../server/paperSync";

export const metadata: Metadata = {
  title: "Daruma",
  description: "An AI agent that trades HSKSwap inside limits you set, and lets anyone check what it did.",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1 };

export const dynamic = "force-dynamic";

// the brand's five faces, downloaded when the app is built and served from its own origin: a page's type never waits on,
// or tells, a third party. Only the Latin faces are preloaded; the Korean ones arrive in unicode-range slices on use
const display = Shippori_Mincho({
  weight: ["600", "800"],
  subsets: ["latin"],
  display: "swap",
  variable: "--dm-face-display",
});
const ui = Zen_Kaku_Gothic_New({
  weight: ["400", "500", "700"],
  subsets: ["latin"],
  display: "swap",
  variable: "--dm-face-ui",
});
const figure = DM_Mono({ weight: ["400", "500"], subsets: ["latin"], display: "swap", variable: "--dm-face-figure" });
const sansKr = Noto_Sans_KR({
  weight: ["400", "500", "700"],
  subsets: ["latin"],
  display: "swap",
  preload: false,
  variable: "--dm-face-sans-kr",
});
const serifKr = Noto_Serif_KR({
  weight: ["600"],
  subsets: ["latin"],
  display: "swap",
  preload: false,
  variable: "--dm-face-serif-kr",
});
const FACES = [display, ui, figure, sansKr, serifKr].map((f) => f.variable).join(" ");

/** How long a page waits for the chain's first reading before it is sent without it. */
const FIRST_READ_WAIT_MS = 3_000;

function wire<T>(v: T): Wire<T> {
  return JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x))) as Wire<T>;
}

/**
 * Every page: the visitor's language and theme rendered by the server, the status strip (PRD V14) from the chain at the
 * latest block, the rail or bottom bar, and one live stream for everything on the page.
 */
export default async function RootLayout({ children }: { children: ReactNode }) {
  const { lang, theme } = await readPrefs();
  const l = live();
  // the first read is waited for only briefly: the page's live stream fills the strip in when the chain answers
  const card: LiveCard | undefined =
    l.card ??
    (await Promise.race([
      l.tick().catch(() => undefined),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), FIRST_READ_WAIT_MS)),
    ]));
  const now = Math.floor(Date.now() / 1000);
  const paperSync = card?.mode === "paper" ? await readPaperSync() : null;
  return (
    <html lang={lang} data-theme={theme} className={FACES}>
      <body className="dm-texture">
        <LiveProvider
          initial={card ? wire(card) : null}
          initialError={l.error ?? null}
          seq={l.bus.head()}
          epoch={l.bus.epoch}
        >
          <div className="frame">
            <Nav lang={lang} />
            <div className="content">
              <header className="top">
                <Link href="/" prefetch={false} className="phone-mark" aria-label="Daruma">
                  <img src="/icon.svg" alt="" width={32} height={32} />
                  <span className="dm-display">Daruma</span>
                </Link>
                <StatusStrip lang={lang} serverNow={now} paperSync={paperSync} />
                <Prefs lang={lang} theme={theme} />
              </header>
              {children}
            </div>
          </div>
        </LiveProvider>
      </body>
    </html>
  );
}
