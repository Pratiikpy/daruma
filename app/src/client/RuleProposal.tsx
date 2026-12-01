"use client";
/**
 * A rule said in the conversation, turned into its card (HUMAN 14): the words go to `/api/rules/propose`, which reads the
 * vault's pools at the latest block and builds the exact rule; this shows the card to sign, or the plain reason it cannot
 * be built. Like the settings' proposals it replaces any card on screen the moment a new one is asked for, so an older
 * rule is never signable while a newer one loads. Nothing is kept until the owner signs.
 */
import { useEffect, useState } from "react";
import { getAddress } from "viem";
import type { Bilingual, Lang } from "../lib/i18n";
import { RuleCard, type RuleCardData, type RuleReading } from "./RuleCard";

type Got =
  | { readonly kind: "card"; readonly n: number; readonly reading: RuleReading; readonly card: RuleCardData }
  | { readonly kind: "reason"; readonly lang: Lang; readonly reason: Bilingual }
  | { readonly kind: "failed"; readonly lang: Lang; readonly what: Bilingual };

const bi = (en: string, ko: string): Bilingual => ({ en, ko });

export function RuleProposal({ request }: { request?: { readonly text: string; readonly n: number } }) {
  const said = request?.text;
  const n = request?.n;
  const [got, setGot] = useState<Got | null>(null);
  const [busy, setBusy] = useState(false);
  const lang: Lang = got === null ? "en" : got.kind === "card" ? got.reading.lang : got.lang;

  useEffect(() => {
    if (said === undefined || said.trim().length === 0 || n === undefined) return;
    const controller = new AbortController();
    const asked: Lang = /[가-힣]/.test(said) ? "ko" : "en";
    setGot(null);
    setBusy(true);
    void (async () => {
      try {
        const res = await fetch(`/api/rules/propose?text=${encodeURIComponent(said)}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const j = (await res.json()) as Record<string, unknown>;
        if (!res.ok) {
          const err = j.error as { message?: string; said?: Bilingual } | undefined;
          return setGot({
            kind: "failed",
            lang: asked,
            what:
              err?.said ??
              bi(
                `I could not read the vault: ${err?.message ?? res.status}. Nothing was kept.`,
                `금고를 읽지 못했습니다: ${err?.message ?? res.status}. 아무것도 보관하지 않았습니다.`,
              ),
          });
        }
        if (j.ok !== true) return setGot({ kind: "reason", lang: asked, reason: j.reason as Bilingual });
        const s = j.sign as { chainId: number; vault: string; epoch: string };
        setGot({
          kind: "card",
          n,
          card: j.card as RuleCardData,
          reading: {
            lang: asked,
            chainId: s.chainId,
            vault: getAddress(s.vault),
            epoch: BigInt(s.epoch),
            owner: getAddress(j.owner as string),
            quote: j.quote as { symbol: string; decimals: number },
          },
        });
      } catch (e) {
        if (controller.signal.aborted) return;
        setGot({
          kind: "failed",
          lang: asked,
          what: bi(
            `I could not read the vault: ${(e as Error).message}. Nothing was kept.`,
            `금고를 읽지 못했습니다: ${(e as Error).message}. 아무것도 보관하지 않았습니다.`,
          ),
        });
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    })();
    return () => controller.abort();
  }, [n, said]);

  if (got === null && !busy) return null;
  return (
    <section className="controls embedded rule-proposal" aria-label={lang === "en" ? "Rule" : "규칙"}>
      {busy && (
        <p className="phase pending" role="status">
          {said !== undefined && /[가-힣]/.test(said) ? "규칙을 만드는 중…" : "Building the rule…"}
        </p>
      )}
      {got?.kind === "card" && (
        <RuleCard key={got.n} reading={got.reading} card={got.card} takeFocus onDismiss={() => setGot(null)} />
      )}
      {got?.kind === "reason" && (
        <p className="reason" role="status">
          {got.reason[got.lang]}
        </p>
      )}
      {got?.kind === "failed" && (
        <p className="phase failed" role="status" aria-live="polite">
          <span className="seal" aria-hidden="true">
            ✕
          </span>
          {got.what[got.lang]}
        </p>
      )}
    </section>
  );
}
