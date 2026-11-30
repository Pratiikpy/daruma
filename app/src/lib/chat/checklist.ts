/**
 * The first-run checklist on the empty chat (PRODUCT 4.2), each step read from the chain where it lives: the wallet
 * (in the browser), the vault's limits, its money, its agent key and the agent's heartbeat. Each row says waiting, done
 * or needs attention, with one line of why, and which of paper or live this is, read from the node (PRD Q1). The
 * wallet's own HSKSwap history (PRD W7, an M8 Should) joins when it is built.
 */
import type { Bilingual } from "../i18n";
import { runsOn, type Mode } from "../mode";

export type StepState = "done" | "waiting" | "attention";

export interface Step {
  readonly key: "wallet" | "mode" | "limits" | "funds" | "agent" | "running";
  readonly name: Bilingual;
  readonly state: StepState;
  readonly why: Bilingual;
}

export interface ChecklistInput {
  /** Paper mode's copy or a live network, as the node names itself (`lib/mode.ts`). */
  readonly mode: Mode;
  readonly chainId: number;
  /** The account the browser's wallet shows, if any (never asked for; read with `eth_accounts`). */
  readonly account: string | null;
  readonly owner: string;
  readonly now: number;
  readonly mandateExpiry: number;
  readonly equity: bigint;
  readonly quoteSymbol: string;
  readonly agent: string;
  readonly agentExpiry: number;
  readonly lastHeartbeat: number;
  readonly heartbeatTimeout: number;
}

const bi = (en: string, ko: string): Bilingual => ({ en, ko });
const ZERO = /^0x0{40}$/i;

export function checklist(x: ChecklistInput): Step[] {
  const owner = x.owner.toLowerCase();
  const wallet: Step =
    x.account === null
      ? {
          key: "wallet",
          name: bi("Connect a wallet", "지갑 연결"),
          state: "waiting",
          why: bi(
            "Needed only to change something; everything here can be read without one.",
            "바꿀 때만 필요합니다. 읽기는 지갑 없이 됩니다.",
          ),
        }
      : x.account.toLowerCase() === owner
        ? {
            key: "wallet",
            name: bi("Connect a wallet", "지갑 연결"),
            state: "done",
            why: bi("The vault's owner is connected.", "금고 소유자가 연결됨."),
          }
        : {
            key: "wallet",
            name: bi("Connect a wallet", "지갑 연결"),
            state: "attention",
            why: bi(
              "The connected wallet is not this vault's owner: it can read, not change.",
              "연결된 지갑은 이 금고의 소유자가 아니어서 읽기만 할 수 있습니다.",
            ),
          };
  const left = x.mandateExpiry - x.now;
  const limits: Step =
    left <= 0
      ? {
          key: "limits",
          name: bi("Set your limits", "한도 정하기"),
          state: "attention",
          why: bi(
            "Your limits have expired: nothing trades until you renew them.",
            "한도 기간이 끝나 갱신할 때까지 거래하지 않습니다.",
          ),
        }
      : {
          key: "limits",
          name: bi("Set your limits", "한도 정하기"),
          state: "done",
          why: bi(
            `In force for ${Math.ceil(left / 86_400)} more days.`,
            `앞으로 ${Math.ceil(left / 86_400)}일 동안 유효.`,
          ),
        };
  const funds: Step =
    x.equity > 0n
      ? {
          key: "funds",
          name: bi("Fund your vault", "금고에 입금"),
          state: "done",
          why: bi("The vault holds money to trade.", "금고에 거래할 돈이 있습니다."),
        }
      : {
          key: "funds",
          name: bi("Fund your vault", "금고에 입금"),
          state: "waiting",
          why: bi(`Deposit ${x.quoteSymbol} from the Limits screen.`, `한도 화면에서 ${x.quoteSymbol}를 입금하세요.`),
        };
  const agent: Step = ZERO.test(x.agent)
    ? {
        key: "agent",
        name: bi("Authorise the agent", "에이전트 승인"),
        state: "waiting",
        why: bi("No agent key is set: the agent cannot trade.", "에이전트 키가 없어 거래할 수 없습니다."),
      }
    : x.agentExpiry <= x.now
      ? {
          key: "agent",
          name: bi("Authorise the agent", "에이전트 승인"),
          state: "attention",
          why: bi("The agent's key has expired.", "에이전트 키 기간이 끝났습니다."),
        }
      : {
          key: "agent",
          name: bi("Authorise the agent", "에이전트 승인"),
          state: "done",
          why: bi("Its key may trade inside your limits, and nothing else.", "키는 한도 안에서 거래만 할 수 있습니다."),
        };
  const silent = x.lastHeartbeat === 0 ? null : x.now - x.lastHeartbeat;
  const running: Step =
    silent === null
      ? {
          key: "running",
          name: bi("Start the agent", "에이전트 시작"),
          state: "waiting",
          why: bi("It has not sent a heartbeat yet.", "아직 생존 신호를 보내지 않았습니다."),
        }
      : x.heartbeatTimeout !== 0 && silent > x.heartbeatTimeout
        ? {
            key: "running",
            name: bi("Start the agent", "에이전트 시작"),
            state: "attention",
            why: bi("It has gone silent past its limit.", "한도를 넘어 응답이 없습니다."),
          }
        : {
            key: "running",
            name: bi("Start the agent", "에이전트 시작"),
            state: "done",
            why: bi("It is running: its last heartbeat is within its limit.", "작동 중: 마지막 신호가 한도 안입니다."),
          };
  // which one this is, said the way every screen says it (the footer reads the same sentence)
  const mode: Step = {
    key: "mode",
    name: bi("Paper or live", "모의 또는 실거래"),
    state: "done",
    why: bi(runsOn(x.chainId, x.mode, "en"), runsOn(x.chainId, x.mode, "ko")),
  };
  return [wallet, mode, limits, funds, agent, running];
}
