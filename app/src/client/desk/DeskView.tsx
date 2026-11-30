"use client";
/**
 * The desk (PRODUCT 4.4): everything the agent is doing, read from the chain, its signed record and the recorder. The
 * tiles and positions follow the page's live stream; the rest is the server's reading at the block it names. After an
 * owner's action lands, the page is read again.
 */
import { useRouter } from "next/navigation";
import { mascotSvg } from "@daruma/brand";
import type { Lang, Theme } from "../../lib/i18n";
import { Feed } from "./Feed";
import { Positions } from "./Positions";
import { Risk } from "./Risk";
import { bi, type Facts } from "./shared";
import { Spread } from "./Spread";
import { Tiles } from "./Tiles";
import { busyLine } from "../../lib/busy";
import { PendingRead } from "../PendingRead";

const T = {
  title: bi("The desk", "데스크"),
  lead: bi(
    "Everything the agent is doing, read from the chain and its own record.",
    "에이전트가 하는 모든 일을 체인과 그 기록에서 읽어 보여 줍니다.",
  ),
  failed: bi(
    "Could not read balances from HSK Chain. The last known values are shown, as of block {block}.",
    "HSK Chain에서 잔고를 읽지 못했습니다. 블록 {block} 기준의 마지막 값을 보여 줍니다.",
  ),
  none: bi(
    "Could not read the desk from HSK Chain, and there is nothing read before to show. Your funds and limits are unaffected.",
    "HSK Chain에서 데스크를 읽지 못했고 이전에 읽은 내용도 없습니다. 자금과 한도에는 영향이 없습니다.",
  ),
  retry: bi("Read again", "다시 읽기"),
};

export function DeskView({
  lang,
  facts,
  error,
  busyUntil = null,
  pending = false,
  serverNow,
  spreadStaleMs,
  theme = "charm",
}: {
  lang: Lang;
  facts: Facts | null;
  error: string | null;
  /** When HSK Chain's RPC asked the server to wait: the next read (ms). */
  busyUntil?: number | null;
  /** The first reading is still on its way (not a failure). */
  pending?: boolean;
  serverNow: number;
  spreadStaleMs: number;
  theme?: Theme;
}) {
  const router = useRouter();
  const refresh = () => router.refresh();
  const state =
    facts === null
      ? "watching"
      : facts.card.state === "paused"
        ? "halted"
        : facts.card.state === "entries paused"
          ? "paused"
          : "watching";
  return (
    <>
      <header className="page-head">
        <span
          className="page-mascot"
          aria-hidden="true"
          // the brand kit draws the mascot as SVG from fixed shapes; nothing in it comes from outside
          dangerouslySetInnerHTML={{ __html: mascotSvg({ state, size: 64, lang, theme, decorative: true }) }}
        />
        <div>
          <h1 className="dm-display">{T.title[lang]}</h1>
          <p className="lead">{T.lead[lang]}</p>
        </div>
      </header>
      {pending && facts === null ? (
        <PendingRead what={{ en: "the desk", ko: "데스크" }} lang={lang} />
      ) : error === null ? null : (
        <p className="banner refuse" role="alert">
          {facts === null
            ? T.none[lang]
            : T.failed[lang].replace("{block}", Number(facts.card.block).toLocaleString("en-US"))}{" "}
          {busyUntil === null ? null : <>{busyLine(busyUntil, lang)} </>}
          <button type="button" onClick={refresh}>
            {T.retry[lang]}
          </button>
        </p>
      )}
      {facts === null ? null : (
        <>
          <Tiles f={facts} lang={lang} />
          <Positions f={facts} lang={lang} onDone={refresh} />
          <Risk f={facts} lang={lang} />
          <Spread
            view={facts.spread.view}
            why={facts.spread.why}
            lang={lang}
            nowMs={serverNow * 1_000}
            staleMs={spreadStaleMs}
          />
          <Feed f={facts} lang={lang} now={serverNow} onRetry={refresh} />
        </>
      )}
    </>
  );
}
