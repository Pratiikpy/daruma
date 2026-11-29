"use client";
/**
 * The browser's wallet, for the few calls the owner makes (PRD C5'). One path for every transaction: connect, check the
 * account (the owner, where only the owner may act) and the chain, ask the vault first with `eth_call` so a refusal is
 * explained before anything is signed, send, and wait for the block. Every failure comes back as one plain sentence.
 */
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

export type Outcome = { readonly ok: true; readonly tx: Hex | null } | { readonly ok: false; readonly why: Bilingual };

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

export function userRejected(e: unknown): boolean {
  let cur: unknown = e;
  for (let i = 0; i < 10 && cur !== null && typeof cur === "object"; i++) {
    if ((cur as { code?: unknown }).code === 4001) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

/** A failure from the wallet or the vault, as one sentence. */
export function failure(e: unknown, ctx: ErrorContext): Bilingual {
  if (userRejected(e))
    return bi("You declined in your wallet. Nothing was sent.", "지갑에서 거절했습니다. 아무것도 보내지 않았습니다.");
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
export async function connect(chainId: number, owner: Address | null): Promise<Connected | Bilingual> {
  const p = provider();
  if (p === null) return NO_WALLET;
  const wallet = createWalletClient({ transport: custom(p) });
  const [account] = await wallet.requestAddresses();
  if (account === undefined)
    return bi(
      "Your wallet shared no account. Nothing was sent.",
      "지갑이 계정을 알려 주지 않았습니다. 아무것도 보내지 않았습니다.",
    );
  if (owner !== null && getAddress(account) !== owner) {
    return bi(
      `The connected wallet ${account} is not this vault's owner (${owner}). Nothing was sent.`,
      `연결된 지갑 ${account}은 이 금고의 소유자(${owner})가 아닙니다. 아무것도 보내지 않았습니다.`,
    );
  }
  if ((await wallet.getChainId()) !== chainId) await wallet.switchChain({ id: chainId });
  const chain = defineChain({
    id: chainId,
    name: `HSK Chain ${chainId}`,
    nativeCurrency: { name: "HSK", symbol: "HSK", decimals: 18 },
    rpcUrls: { default: { http: [] } },
  });
  return { account: getAddress(account), wallet, pub: createPublicClient({ transport: custom(p) }), chain };
}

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
        : bi("The vault would refuse this. Nothing was sent.", "금고가 거부합니다. 아무것도 보내지 않았습니다."),
    };
  }
  try {
    const hash = await c.wallet.sendTransaction({ account: c.account, chain: c.chain, to: call.to, data: call.data });
    onSent();
    const r = await c.pub.waitForTransactionReceipt({ hash });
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
  } catch (e) {
    return { ok: false, why: failure(e, ctx) };
  }
}
