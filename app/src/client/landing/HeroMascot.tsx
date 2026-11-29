"use client";
/**
 * The large daruma on the landing page. Its face follows the vault on the live stream (DESIGN 1: the face is the
 * agent's state), and the caption beside it says the state in words, so the drawing is never the only carrier.
 */
import { mascotSvg, type MascotState } from "@daruma/brand";
import { useLive } from "../LiveProvider";
import type { Bilingual, Lang, Theme } from "../../lib/i18n";

type CardState = "trading" | "paused" | "entries paused" | "limits expired" | "agent stopped";

const FACE: Readonly<Record<CardState, MascotState>> = {
  trading: "watching",
  paused: "halted",
  "entries paused": "paused",
  // the kit has no face for a silent agent: its eyes are closed (it is not acting) and the caption says why
  "agent stopped": "paused",
  "limits expired": "paused",
};

const SAYS: Readonly<Record<CardState, Bilingual>> = {
  trading: { en: "Watching the pools, inside your limits.", ko: "한도 안에서 풀을 지켜보는 중." },
  paused: { en: "Halted by the owner: nothing trades.", ko: "주인이 중단함: 아무것도 거래하지 않음." },
  "entries paused": { en: "Not buying: new entries are paused.", ko: "매수 안 함: 새 진입이 멈춤." },
  "agent stopped": {
    en: "The agent is stopped: its heartbeat went silent.",
    ko: "에이전트가 멈춤: 신호가 끊김.",
  },
  "limits expired": { en: "The limits have expired: nothing trades.", ko: "한도가 만료됨: 아무것도 거래하지 않음." },
};

export function HeroMascot({ lang, theme }: { lang: Lang; theme: Theme }) {
  const { card } = useLive();
  const state = (card?.state ?? null) as CardState | null;
  const face: MascotState = state === null ? "watching" : FACE[state];
  return (
    <figure className="hero-mascot">
      <span
        className="hero-mascot-art"
        aria-hidden="true"
        // the brand kit draws the mascot as SVG from fixed shapes; nothing in it comes from outside
        dangerouslySetInnerHTML={{ __html: mascotSvg({ state: face, size: 168, lang, theme, decorative: true }) }}
      />
      <figcaption className="dm-source" aria-live="polite">
        {state === null ? (lang === "en" ? "Reading the vault…" : "금고를 읽는 중…") : SAYS[state][lang]}
      </figcaption>
    </figure>
  );
}
