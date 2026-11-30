"use client";
/**
 * The status strip on every page (PRODUCT 4.1, PRD V14, P9): the mode badge, the chain and its block, the agent's last
 * heartbeat with its age (red once it is older than the vault's heartbeat timeout, when anyone may close the
 * positions), the limits line, and Pause and Halt, which the owner's or the guardian's wallet sends straight to the
 * vault, each after a one-line confirmation; Resume is the owner's. Below it, at most one banner, in order of
 * priority. Rendered by the server first, then kept live by the page's one stream.
 */
import { useEffect, useRef, useState } from "react";
import { getAddress, stringToHex, type Address, type Hex } from "viem";
import { encodeFunctionData } from "viem";
import { mandateVaultAbi } from "@daruma/abi";
import type { Bilingual, Lang } from "../lib/i18n";
import { ago, banner as bannerOf, heartbeat, heartbeatText, limitsLine } from "../lib/strip";
import { STRIP_EVENT } from "../lib/chat/commands";
import { MODE_TEXT, syncLine, type PaperSync } from "../lib/mode";
import { useLive } from "./LiveProvider";
import type { Wire } from "./useLiveCard";
import type { LiveCard } from "../lib/card";
import { connect, failure, ownerOnly, ownerOrGuardian, send, type Connected } from "./wallet";
import { isFresh } from "../lib/fresh";

const bi = (en: string, ko: string): Bilingual => ({ en, ko });

const T = {
  copyOf: bi("a copy of ", "복사본: "),
  net: { 133: bi("HSK Chain testnet", "HSK Chain 테스트넷"), 177: bi("HSK Chain", "HSK Chain") } as Record<
    number,
    Bilingual
  >,
  block: bi("block", "블록"),
  pause: bi("Pause", "멈춤"),
  halt: bi("Halt", "중지"),
  resume: bi("Resume", "재개"),
  cancel: bi("Cancel", "취소"),
  confirmPause: bi(
    "Pause new trades? Exits and stops keep working. Your wallet sends it to the vault.",
    "새 거래를 멈출까요? 청산과 손절은 계속 작동합니다. 지갑이 금고에 보냅니다.",
  ),
  confirmHalt: bi(
    "Halt the vault? Nothing trades until you resume; you can still withdraw. Your wallet sends it to the vault.",
    "금고를 중지할까요? 재개할 때까지 아무것도 거래하지 않으며, 출금은 계속 할 수 있습니다. 지갑이 금고에 보냅니다.",
  ),
  confirmResume: bi(
    "Resume trading inside your limits? Your wallet sends it to the vault.",
    "한도 안에서 거래를 재개할까요? 지갑이 금고에 보냅니다.",
  ),
  nothing: bi(
    "Nothing to resume: the vault is already trading. Nothing was sent.",
    "재개할 것이 없습니다. 금고는 이미 거래 중이며 아무것도 보내지 않았습니다.",
  ),
  sending: bi("Asking your wallet…", "지갑에 요청하는 중…"),
  done: bi("Done; the vault shows it from this block.", "완료. 이 블록부터 금고에 반영됩니다."),
};

type Act = "pause" | "halt" | "resume";

/** What Resume must send, from the vault's state at the latest block: lift a halt, then a pause of new trades. */
async function resumeCalls(c: Connected, vault: Address): Promise<Hex[]> {
  const [paused, entries] = await Promise.all([
    c.pub.readContract({ address: vault, abi: mandateVaultAbi, functionName: "paused" }),
    c.pub.readContract({ address: vault, abi: mandateVaultAbi, functionName: "entriesPaused" }),
  ]);
  return [
    ...(paused ? [encodeFunctionData({ abi: mandateVaultAbi, functionName: "unpause" })] : []),
    ...(entries ? [encodeFunctionData({ abi: mandateVaultAbi, functionName: "resumeEntries" })] : []),
  ];
}

const RESULT_SHOWN_MS = 8_000;

/** The card from the stream, with the strip's big numbers back as bigints. */
function revive(card: Wire<LiveCard>) {
  const s = card.strip;
  return {
    ...card,
    strip: { ...s, maxTradeQuote: BigInt(s.maxTradeQuote), roles: { ...s.roles, agentGas: BigInt(s.roles.agentGas) } },
  };
}
/** HSK Chain makes a block about every 2 s; a reading older than this is shown as stale, with its age. */

export function StatusStrip({
  lang,
  serverNow,
  paperSync = null,
}: {
  lang: Lang;
  serverNow: number;
  paperSync?: PaperSync | null;
}) {
  const { card, status, error } = useLive();
  const [now, setNow] = useState(serverNow);
  const [announced, setAnnounced] = useState<{ key: string; text: Bilingual } | null>(null);
  const [asking, setAsking] = useState<Act | null>(null);
  const [result, setResult] = useState<{ ok: boolean | "pending"; text: Bilingual } | null>(null);
  const [busy, setBusy] = useState(false);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  // the confirmation takes the keyboard's focus when it opens, and gives it back when it closes
  useEffect(() => {
    if (asking !== null) confirmRef.current?.focus();
    else openerRef.current?.focus();
  }, [asking]);
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, []);
  // the chat's /pause, /resume and /halt open this same confirmation: nothing is sent without it
  useEffect(() => {
    const open = (e: Event) => {
      const act = (e as CustomEvent<{ act?: string }>).detail?.act;
      if (act !== "pause" && act !== "halt" && act !== "resume") return;
      openerRef.current = document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
      setResult(null);
      setAsking(act);
      window.scrollTo({ top: 0, behavior: "smooth" });
    };
    window.addEventListener(STRIP_EVENT, open);
    return () => window.removeEventListener(STRIP_EVENT, open);
  }, []);
  // a success note gives way after a while; the strip and banner already show the new state. Failures stay.
  useEffect(() => {
    if (result?.ok !== true) return;
    const t = setTimeout(() => setResult(null), RESULT_SHOWN_MS);
    return () => clearTimeout(t);
  }, [result]);

  // what a screen reader is told: the banner as it was when its key last changed. Only a new key is news; the text
  // under one key moves with the clock ("… 41 min ago"). Kept from render to render, as React's docs describe
  const bannerNow = card === null ? null : bannerOf(revive(card), now);
  if ((bannerNow?.key ?? null) !== (announced?.key ?? null)) {
    setAnnounced(bannerNow === null ? null : { key: bannerNow.key, text: bannerNow.text });
  }

  if (card === null) {
    return (
      <div className="strip">
        <span className="dm-source" role="status">
          {error === null
            ? lang === "en"
              ? "Reading HSK Chain…"
              : "HSK Chain을 읽는 중…"
            : lang === "en"
              ? "HSK Chain is not answering yet; trying again."
              : "HSK Chain이 아직 응답하지 않습니다. 다시 시도하는 중입니다."}
        </span>
      </div>
    );
  }
  const s = card.strip;
  // the block is the chain's, not the page's: stale once it is older than a few blocks or the last read failed
  const blockAge = Math.max(0, now - card.blockTime);
  const fresh = isFresh(card, status, error, now);
  const q = card.quoteDecimals;
  const live = revive(card);
  const beat = heartbeat(live, now);
  const halted = s.paused;
  const entries = s.entriesPaused;
  const limits = limitsLine(live, lang);
  const banner = bannerOf(live, now);

  const ask = (a: Act, e: { currentTarget: HTMLButtonElement }) => {
    openerRef.current = e.currentTarget;
    setResult(null);
    setAsking(a);
  };

  async function act(a: Act) {
    if (card === null) return;
    setBusy(true);
    setResult(null);
    const ctx = { quoteDecimals: q, quoteSymbol: card.quoteSymbol };
    try {
      const owner = getAddress(s.roles.owner);
      const guardian = s.roles.guardian === null ? null : getAddress(s.roles.guardian);
      // the vault lets the guardian pause and halt; resuming is the owner's alone
      const who = a === "resume" ? ownerOnly(owner) : ownerOrGuardian(owner, guardian);
      const c = await connect(card.chainId, who);
      if ("en" in c) return setResult({ ok: false, text: c });
      const vault = getAddress(card.vault) as Address;
      // the pause records who made it, so the banner can say so
      const by = c.account === owner ? "by the owner" : "by the guardian";
      const calls: Hex[] =
        a === "pause"
          ? [
              encodeFunctionData({
                abi: mandateVaultAbi,
                functionName: "pauseEntries",
                args: [stringToHex(by, { size: 32 })],
              }),
            ]
          : a === "halt"
            ? [encodeFunctionData({ abi: mandateVaultAbi, functionName: "pause" })]
            : await resumeCalls(c, vault);
      // Resume clears whatever stops trading, read from the vault now rather than from the card, which can be a block old
      if (calls.length === 0) {
        setAsking(null);
        return setResult({ ok: true, text: T.nothing });
      }
      let out: Awaited<ReturnType<typeof send>> = { ok: true, tx: "0x" };
      for (const data of calls) {
        out = await send(c, { to: vault, data }, ctx);
        if (out.ok !== true) break;
      }
      setResult(
        out.ok === true
          ? { ok: true, text: T.done }
          : out.ok === "pending"
            ? { ok: "pending", text: out.why }
            : { ok: false, text: out.why },
      );
      if (out.ok === true) setAsking(null);
    } catch (e) {
      setResult({ ok: false, text: failure(e, ctx) });
    } finally {
      setBusy(false);
    }
  }

  const net = T.net[card.chainId] ?? bi(`chain ${card.chainId}`, `체인 ${card.chainId}`);
  return (
    <div className="strip-wrap">
      <div className="strip">
        <span className={`mode ${card.mode}`}>
          {MODE_TEXT[card.mode].badge[lang]} · {card.mode === "paper" ? T.copyOf[lang] : ""}
          {net[lang]}
        </span>
        <span className={`dm-source block-dot${fresh ? "" : " stale"}`}>
          <span className={`dot ${fresh ? "on" : "off"}`} aria-hidden="true" /> {T.block[lang]}{" "}
          {Number(card.block).toLocaleString("en-US")}
          {fresh ? null : <> · {ago(blockAge, lang)}</>}
        </span>
        <span className={`agent ${beat.kind === "alive" ? "alive" : "stopped"}`}>{heartbeatText(beat, lang)}</span>
        {/* the controls are one group: on a narrow screen they move to their own row together, never split */}
        <span className="strip-acts">
          {halted || entries ? (
            <button type="button" onClick={(e) => ask("resume", e)} disabled={busy}>
              {T.resume[lang]}
            </button>
          ) : (
            <button type="button" className="pause" onClick={(e) => ask("pause", e)} disabled={busy}>
              {T.pause[lang]}
            </button>
          )}
          {/* Halt stays reachable from a pause: stopping everything must never need a resume first */}
          {halted ? null : (
            <button type="button" className="halt" onClick={(e) => ask("halt", e)} disabled={busy}>
              {T.halt[lang]}
            </button>
          )}
        </span>
      </div>
      {card.mode === "paper" && (
        // never in the banner slot: the slot shows one message at a time, and paper must never be hidden by another
        <p className="paper-note" role="note">
          {MODE_TEXT.paper.note?.[lang]}
          {paperSync === null ? null : <> {syncLine(paperSync, now, lang)}</>}
        </p>
      )}
      <p className="limits-line dm-source">{limits}</p>
      {asking !== null && (
        <div
          className="confirm"
          role="alertdialog"
          aria-label={T[asking][lang]}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !busy) setAsking(null);
          }}
        >
          <span>
            {(asking === "pause" ? T.confirmPause : asking === "halt" ? T.confirmHalt : T.confirmResume)[lang]}
          </span>
          <button ref={confirmRef} type="button" className="primary" onClick={() => void act(asking)} disabled={busy}>
            {busy ? T.sending[lang] : T[asking][lang]}
          </button>
          <button type="button" onClick={() => (setAsking(null), setResult(null))} disabled={busy}>
            {T.cancel[lang]}
          </button>
        </div>
      )}
      {result !== null && (
        <p
          className={`phase ${result.ok === true ? "done" : result.ok === "pending" ? "pending" : "failed"}`}
          role="status"
        >
          {result.text[lang]}
        </p>
      )}
      {banner !== null && <p className={`banner ${banner.tone}`}>{banner.text[lang]}</p>}
      {/* announced when the banner's meaning changes, not each minute its "… ago" moves */}
      <p className="sr-only" role="status">
        {announced?.text[lang] ?? ""}
      </p>
    </div>
  );
}
