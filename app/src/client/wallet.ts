"use client";
/**
 * The browser's wallet, for the few calls the owner makes (PRD C5'). One path for every transaction: connect, check the
 * account (the owner, where only the owner may act) and the chain, ask the vault first with `eth_call` so a refusal is
 * explained before anything is signed, send, and wait for the block. Every failure comes back as one plain sentence.
 */
import { CHAINS } from "../lib/chains";
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  getAddress,
  type Address,
  type EIP1193Provider,
  type Hex,
} from "viem";
import { explainRevert, type ErrorContext } from "../lib/controls/errors";
import type { Bilingual } from "../lib/controls/proposal";

const bi = (en: string, ko: string): Bilingual => ({ en, ko });

export const NO_WALLET = bi(
  "No wallet was found in this browser. Open this page in a wallet's browser or install one. Nothing was sent.",
  "이 브라우저에서 지갑을 찾지 못했습니다. 지갑 브라우저에서 열거나 지갑을 설치하세요. 아무것도 보내지 않았습니다.",
);

export type Outcome =
  | { readonly ok: true; readonly tx: Hex | null }
  | { readonly ok: false; readonly why: Bilingual }
  /** Sent, but its receipt could not be read: the outcome is not known, and is never reported as a failure. */
  | { readonly ok: "pending"; readonly tx: Hex; readonly why: Bilingual };

export function provider(): EIP1193Provider | null {
  return (globalThis as { ethereum?: EIP1193Provider }).ethereum ?? null;
}

/** Revert data anywhere in a viem error chain. */
export function revertData(e: unknown): Hex | null {
  let cur: unknown = e;
  for (let i = 0; i < 10 && cur !== null && typeof cur === "object"; i++) {
    const d = (cur as { data?: unknown }).data;
    if (typeof d === "string" && /^0x[0-9a-f]{8}/i.test(d)) return d as Hex;
    if (d !== null && typeof d === "object" && typeof (d as { data?: unknown }).data === "string")
      return (d as { data: Hex }).data;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}

/** Whether `code` is anywhere in a viem error chain (an outer error often carries a code of its own). */
function hasCode(e: unknown, code: number): boolean {
  let cur: unknown = e;
  for (let i = 0; i < 10 && cur !== null && typeof cur === "object"; i++) {
    if ((cur as { code?: unknown }).code === code) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

export function userRejected(e: unknown): boolean {
  return hasCode(e, 4001);
}

/**
 * EIP-1193 4100: the wallet has not let this site use the account or the method (QA 2026-12-02, MetaMask 13: the raw
 * "has not been authorized by the user" told the owner nothing to do).
 */
const NOT_AUTHORIZED = bi(
  "Your wallet has not allowed this site to use your account for this. Open your wallet, check this site is connected with the account that owns the vault, and try again. Nothing was sent.",
  "지갑이 이 사이트에 계정 사용을 허락하지 않았습니다. 지갑을 열어 금고 소유 계정으로 이 사이트가 연결되어 있는지 확인한 뒤 다시 시도해 주세요. 아무것도 보내지 않았습니다.",
);

/** A failure from the wallet or the vault, as one sentence. */
export function failure(e: unknown, ctx: ErrorContext): Bilingual {
  if (userRejected(e))
    return bi("You declined in your wallet. Nothing was sent.", "지갑에서 거절했습니다. 아무것도 보내지 않았습니다.");
  if (hasCode(e, 4100)) return NOT_AUTHORIZED;
  const d = revertData(e);
  if (d) return explainRevert(d, ctx);
  const line = (e instanceof Error ? e.message : String(e)).split("\n")[0] ?? "";
  return bi(`Your wallet reported: ${line}`, `지갑이 알려 온 내용: ${line}`);
}

export interface Connected {
  readonly account: Address;
  readonly wallet: ReturnType<typeof createWalletClient>;
  readonly pub: ReturnType<typeof createPublicClient>;
  readonly chain: ReturnType<typeof defineChain>;
}

/** Connect, and switch to the vault's chain; with `owner`, refuse any other account. */

/** Whose wallet may make a call: the owner alone, the owner or the guardian, or anyone (a ready change). */
export interface Who {
  readonly allowed: readonly Address[] | null;
  /** How the allowed accounts are named in a refusal. */
  readonly named: Bilingual;
}

/**
 * Connect, and switch to the vault's chain, adding it to the wallet when the wallet does not know it; with `who`,
 * refuse any account it does not allow.
 */
export async function connect(chainId: number, who: Who | null): Promise<Connected | Bilingual> {
  const p = provider();
  if (p === null) return NO_WALLET;
  const known = CHAINS[chainId];
  const chain = defineChain({
    id: chainId,
    name: known?.name ?? `HSK Chain ${chainId}`,
    nativeCurrency: { name: "HSK", symbol: "HSK", decimals: 18 },
    rpcUrls: { default: { http: known ? [known.rpc] : [] } },
    ...(known ? { blockExplorers: { default: { name: "Explorer", url: known.explorer } } } : {}),
  });
  const wallet = createWalletClient({ transport: custom(p) });
  const [account] = await wallet.requestAddresses();
  if (account === undefined)
    return bi(
      "Your wallet shared no account. Nothing was sent.",
      "지갑이 계정을 알려 주지 않았습니다. 아무것도 보내지 않았습니다.",
    );
  if (who !== null && who.allowed !== null && !who.allowed.includes(getAddress(account))) {
    return bi(
      `The connected wallet ${account} is not ${who.named.en}. Nothing was sent.`,
      `연결된 지갑 ${account}은 ${who.named.ko}가 아닙니다. 아무것도 보내지 않았습니다.`,
    );
  }
  if ((await wallet.getChainId()) !== chainId) {
    try {
      await wallet.switchChain({ id: chainId });
    } catch (e) {
      // EIP-3326: 4902 is a chain the wallet does not know; offer to add it, then it is selected
      if ((e as { code?: number }).code !== 4902 && !/4902|Unrecognized chain/i.test(String(e))) throw e;
      if (!known) return bi(`Your wallet does not know chain ${chainId}.`, `지갑이 체인 ${chainId}를 모릅니다.`);
      await wallet.addChain({ chain });
      await wallet.switchChain({ id: chainId });
    }
  }
  return { account: getAddress(account), wallet, pub: createPublicClient({ transport: custom(p) }), chain };
}

/** The owner alone. */
export const ownerOnly = (owner: Address): Who => ({
  allowed: [owner],
  named: { en: `this vault's owner (${owner})`, ko: `이 금고의 소유자(${owner})` },
});

/** The owner or the guardian: the vault lets either pause, stop an asset or cancel a queued change. */
export const ownerOrGuardian = (owner: Address, guardian: Address | null): Who => ({
  allowed: guardian === null ? [owner] : [owner, guardian],
  named: { en: `this vault's owner (${owner}) or guardian`, ko: `이 금고의 소유자(${owner})나 가디언` },
});

/** Ask the vault, send, wait for the block. `onSent` is told once the transaction is out. */
export async function send(
  c: Connected,
  call: { readonly to: Address; readonly data: Hex },
  ctx: ErrorContext,
  onSent: () => void = () => undefined,
): Promise<Outcome> {
  try {
    await c.pub.call({ account: c.account, to: call.to, data: call.data });
  } catch (e) {
    const d = revertData(e);
    return {
      ok: false,
      why: d
        ? explainRevert(d, ctx)
        : // no answer from the vault is not a refusal by it: the network failed before it could say
          bi(
            "I could not ask the vault just now (the network did not answer). Nothing was sent; try again.",
            "지금 금고에 물어보지 못했습니다(네트워크 응답 없음). 아무것도 보내지 않았습니다. 다시 시도하세요.",
          ),
    };
  }
  let hash: Hex;
  try {
    hash = await c.wallet.sendTransaction({ account: c.account, chain: c.chain, to: call.to, data: call.data });
  } catch (e) {
    return { ok: false, why: failure(e, ctx) };
  }
  onSent();
  try {
    const r = await c.pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (r.status !== "success") {
      return {
        ok: false,
        why: bi(
          "The transaction was included but reverted; nothing changed.",
          "거래가 포함됐지만 되돌려졌습니다. 바뀐 것은 없습니다.",
        ),
      };
    }
    return { ok: true, tx: hash };
  } catch {
    // the transaction left the wallet; only reading its receipt failed
    return {
      ok: "pending",
      tx: hash,
      why: bi(
        `Sent as ${hash.slice(0, 10)}…, but its receipt could not be read yet. It may still land: the live card shows what the vault holds.`,
        `${hash.slice(0, 10)}…로 보냈지만 아직 영수증을 읽지 못했습니다. 반영될 수 있으니 라이브 카드에서 확인하세요.`,
      ),
    };
  }
}
