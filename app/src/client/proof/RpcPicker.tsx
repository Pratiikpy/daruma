"use client";
/**
 * Where the visitor's browser reads HSK Chain (PRD V5a): the public RPC, Daruma's read-only relay (labelled as ours), or
 * their own. Shared by "Verify the whole record" and "Try to break it", each with its own group name.
 */
import type { Bilingual, Lang } from "../../lib/i18n";

export type Choice = "public" | "relay" | "own";

const T: Readonly<Record<string, Bilingual>> = {
  public: { en: "The public RPC", ko: "공개 RPC" },
  relay: { en: "Daruma's relay (this site)", ko: "다루마 중계(이 사이트)" },
  own: { en: "Your own RPC", ko: "직접 지정한 RPC" },
  paperPublic: {
    en: "This is mainnet's RPC: the paper chain is a copy that only this site's relay reaches, so this choice will not find it.",
    ko: "메인넷 RPC입니다. 모의 체인은 이 사이트의 중계로만 닿는 복사본이라 이 선택으로는 찾을 수 없습니다.",
  },
  relayNote: {
    en: "The relay is ours: choose it when the public RPC refuses your network, not when you want to trust nothing here.",
    ko: "중계는 저희 것입니다. 공개 RPC가 거절할 때 쓰고, 이곳을 전혀 믿지 않으려면 쓰지 마세요.",
  },
};

/** Where a visitor's browser reads by default: the public RPC live, this site's relay on paper mode's copy. */
export function defaultChoice(paper: boolean): Choice {
  return paper ? "relay" : "public";
}

/** The URL a choice reads, or null for an own RPC that is not an http(s) address. */
export function rpcUrl(c: Choice, publicRpc: string, own: string): string | null {
  if (c === "public") return publicRpc;
  if (c === "relay") return "/api/rpc";
  return /^https?:\/\/\S+$/.test(own.trim()) ? own.trim() : null;
}

export function RpcPicker({
  lang,
  name,
  legend,
  publicRpc,
  choice,
  own,
  onChoice,
  onOwn,
  paper = false,
}: {
  lang: Lang;
  name: string;
  legend: string;
  publicRpc: string;
  choice: Choice;
  own: string;
  onChoice: (c: Choice) => void;
  onOwn: (url: string) => void;
  paper?: boolean;
}) {
  return (
    <fieldset className="verify-step">
      <legend>{legend}</legend>
      {(["public", "relay", "own"] as const).map((c) => (
        <label key={c} className="rpc-choice">
          <input type="radio" name={name} value={c} checked={choice === c} onChange={() => onChoice(c)} />
          <span>
            {T[c]?.[lang]}
            {c === "public" ? <code> {publicRpc}</code> : null}
          </span>
        </label>
      ))}
      {choice === "own" ? (
        <input
          className="own-rpc"
          value={own}
          onChange={(e) => onOwn(e.target.value)}
          placeholder="https://…"
          aria-label={T.own?.[lang]}
        />
      ) : null}
      {choice === "relay" && !paper ? <p className="dm-source">{T.relayNote?.[lang]}</p> : null}
      {choice === "public" && paper ? <p className="dm-source stale">{T.paperPublic?.[lang]}</p> : null}
    </fieldset>
  );
}
