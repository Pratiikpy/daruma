"use client";
/**
 * The Limits screen (PRODUCT 4.6): the committed limits and the proof the vault holds them, the presets and the form,
 * the proposal card that turns a change into the owner's signature or a queued loosening, the vault, stopping, the
 * history, and how the money stays the owner's. After anything reaches the vault the page is read again from the chain.
 */
import { useRouter } from "next/navigation";
import { useState } from "react";
import { mascotSvg } from "@daruma/brand";
import type { Lang, Theme } from "../../lib/i18n";
import { formValue, type RangeContext } from "../../lib/limits/form";
import type { Field } from "../../lib/controls/mandate";
import { mandateFromWire } from "../../lib/controls/wire";
import { Controls } from "../Controls";
import { History } from "./History";
import { LimitsForm, entriesOf, type Entries } from "./LimitsForm";
import { MandateCard } from "./MandateCard";
import { Presets } from "./Presets";
import { RulesCard } from "./RulesCard";
import { bi, mandateOf, type Facts } from "./shared";
import { StaysYours } from "./StaysYours";
import { StopPanel } from "./StopPanel";
import { VaultCard } from "./VaultCard";
import { busyLine } from "../../lib/busy";
import { PendingRead } from "../PendingRead";

const T = {
  title: bi("Limits", "한도"),
  lead: bi(
    "What the agent may do with your money, as the vault enforces it. Change it here or in chat; your wallet approves every change.",
    "에이전트가 내 돈으로 할 수 있는 일을 금고가 지키는 그대로 보여 줍니다. 여기나 대화에서 바꿀 수 있고, 모든 변경은 지갑으로 승인합니다.",
  ),
  failed: bi(
    "Could not read your vault. The last committed limits are shown.",
    "금고를 읽지 못했습니다. 마지막으로 확정된 한도를 보여 줍니다.",
  ),
  none: bi(
    "Could not read your vault, and there is nothing read before to show. Your funds and limits are unaffected.",
    "금고를 읽지 못했고 이전에 읽은 내용도 없습니다. 자금과 한도에는 영향이 없습니다.",
  ),
  retry: bi("Read again", "다시 읽기"),
  readAt: bi("read at block", "읽은 블록"),
};

export function LimitsView({
  lang,
  facts,
  error,
  busyUntil = null,
  pending = false,
  serverNow,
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
  theme?: Theme;
}) {
  const router = useRouter();
  const [request, setRequest] = useState<{ set?: string; text?: string; lang: Lang; n: number } | undefined>(undefined);
  const m = facts === null ? null : mandateOf(facts);
  const c: RangeContext | null =
    facts === null
      ? null
      : {
          quoteDecimals: facts.quoteDecimals,
          quoteSymbol: facts.quoteSymbol,
          maxTwapWindow: facts.maxTwapWindow,
          now: facts.blockTime,
        };
  const [entries, setEntries] = useState<Entries>(() => (m === null || c === null ? {} : entriesOf(m, c)));
  const [seenVersion, setSeenVersion] = useState(m?.version ?? null);
  // a new version read from the vault resets the form to it
  if (m !== null && c !== null && m.version !== seenVersion) {
    setSeenVersion(m.version);
    setEntries(entriesOf(m, c));
  }
  const refresh = () => router.refresh();
  const next = (r: { set?: string; text?: string }) => setRequest((p) => ({ ...r, lang, n: (p?.n ?? 0) + 1 }));

  const state = facts === null ? "watching" : facts.paused ? "halted" : facts.entriesPaused ? "paused" : "watching";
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
          {facts === null ? null : (
            <p className="dm-source">
              {T.readAt[lang]} {Number(facts.block).toLocaleString("en-US")}
            </p>
          )}
        </div>
      </header>
      {pending && facts === null ? (
        <PendingRead what={{ en: "your vault", ko: "금고" }} lang={lang} />
      ) : error === null ? null : (
        <p className="banner refuse" role="alert">
          {(facts === null ? T.none : T.failed)[lang]} {busyUntil === null ? null : <>{busyLine(busyUntil, lang)} </>}
          <button type="button" onClick={refresh}>
            {T.retry[lang]}
          </button>
        </p>
      )}
      {facts === null || m === null || c === null ? null : (
        <>
          <MandateCard f={facts} m={m} lang={lang} now={serverNow} />
          <section className="card change" aria-label={lang === "en" ? "Change your limits" : "한도 바꾸기"}>
            <Presets
              f={facts}
              lang={lang}
              onUse={(i) => {
                const p = facts.presets[i];
                if (p === undefined) return;
                const pm = mandateFromWire({ ...p.mandate, version: facts.mandate.version } as unknown as Record<
                  string,
                  unknown
                >);
                const filled = { ...entries };
                for (const k of Object.keys(filled) as Field[]) filled[k] = formValue(k, pm, c);
                setEntries(filled);
                document.getElementById("lf-title")?.scrollIntoView({ behavior: "smooth", block: "start" });
              }}
            />
            <LimitsForm
              f={facts}
              m={m}
              lang={lang}
              entries={entries}
              setEntries={setEntries}
              onReview={(set) => next({ set })}
              onAsset={(text) => next({ text })}
            />
            <Controls embedded onChanged={refresh} {...(request === undefined ? {} : { request })} />
          </section>
          <RulesCard f={facts} lang={lang} />
          <VaultCard f={facts} lang={lang} onDone={refresh} now={serverNow} />
          <StopPanel f={facts} lang={lang} onDone={refresh} />
          <History f={facts} lang={lang} />
          <StaysYours f={facts} lang={lang} />
        </>
      )}
    </>
  );
}
