import type { Metadata, Viewport } from "next";
import Link from "next/link";
import { DM_Mono } from "next/font/google";
import localFont from "next/font/local";
import type { ReactNode } from "react";
import "@daruma/brand/brand.css";
import "./app.css";
import "./rules.css";
import { LiveProvider } from "../client/LiveProvider";
import { Nav } from "../client/Nav";
import { Prefs } from "../client/Prefs";
import { StatusStrip } from "../client/StatusStrip";
import type { Wire } from "../client/useLiveCard";
import type { LiveCard } from "../lib/card";
import { live } from "../server/live";
import { readPrefs } from "../server/prefs";
import { readPaperSync } from "../server/paperSync";
import { koFaces } from "../server/koFaces";

export const metadata: Metadata = {
  title: "Daruma",
  description: "An AI agent that trades HSKSwap inside limits you set, and lets anyone check what it did.",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1 };

export const dynamic = "force-dynamic";

// the brand's five faces, served from the app's own origin: a page's type never waits on, or tells, a third party.
// Shippori Mincho and Zen Kaku Gothic New set only the Latin text (Korean is set in Noto), so only their Latin files
// are taken, from Fontsource (OFL-1.1): from Google they come as hundreds of Japanese unicode-range slices whose
// @font-face rules alone were 160 KB of render-blocking CSS on every page. DM Mono, the figures' face, is the one
// preloaded; the rest load on use. The two Noto faces are not here: their 248 slice rules cost an English page about
// 700 ms of main-thread time on a phone, so server/koFaces.ts sends the Hangul slices to Korean pages only
const display = localFont({
  src: [
    {
      path: "../../node_modules/@fontsource/shippori-mincho/files/shippori-mincho-latin-600-normal.woff2",
      weight: "600",
    },
    {
      path: "../../node_modules/@fontsource/shippori-mincho/files/shippori-mincho-latin-800-normal.woff2",
      weight: "800",
    },
  ],
  display: "swap",
  preload: false,
  fallback: ["Noto Serif KR", "serif"],
  variable: "--dm-face-display",
});
const ui = localFont({
  src: [
    {
      path: "../../node_modules/@fontsource/zen-kaku-gothic-new/files/zen-kaku-gothic-new-latin-400-normal.woff2",
      weight: "400",
    },
    {
      path: "../../node_modules/@fontsource/zen-kaku-gothic-new/files/zen-kaku-gothic-new-latin-500-normal.woff2",
      weight: "500",
    },
    {
      path: "../../node_modules/@fontsource/zen-kaku-gothic-new/files/zen-kaku-gothic-new-latin-700-normal.woff2",
      weight: "700",
    },
  ],
  display: "swap",
  preload: false,
  fallback: ["Noto Sans KR", "system-ui", "sans-serif"],
  variable: "--dm-face-ui",
});
const figure = DM_Mono({ weight: ["400", "500"], subsets: ["latin"], display: "swap", variable: "--dm-face-figure" });
const FACES = [display, ui, figure].map((f) => f.variable).join(" ");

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
  const { lang, theme, chosen } = await readPrefs();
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
  const ko = koFaces();
  return (
    <html lang={lang} data-theme={chosen ? theme : undefined} className={FACES}>
      {/* inline, so the faces cost no round trip; `href` and `precedence` make React keep one copy in the head */}
      <style href="ko-faces-base" precedence="faces">
        {ko.baseCss}
      </style>
      {lang === "ko" ? (
        <style href="ko-faces-hangul" precedence="faces">
          {ko.hangulCss}
        </style>
      ) : null}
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
                <Prefs lang={lang} theme={chosen ? theme : null} />
              </header>
              {children}
            </div>
          </div>
        </LiveProvider>
      </body>
    </html>
  );
}
