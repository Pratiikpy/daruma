// What a decision costs (F9, PRD Q8): each settled decision's gas from the receipts of its own transactions, valued at
// the vault's WHSK pool and set against the trade, beside the kernel's ceiling. Before anything has settled on this
// chain, the card says so and shows the one full cycle measured on a fork, labelled as that.
import { formatUnits } from "../../lib/card";
import { gasCommand, type AnchorSource } from "../../lib/commands";
import { GAS_SHARE_MAX_BPS, type CycleCost } from "../../lib/gasCost";
import type { Lang } from "../../lib/i18n";
import type { GasCosts } from "../../server/gasCost";

/** The one cycle measured on a fork, as the core's fork test wrote it (`evidence/gas/fork-133.json`). */
export interface ForkGas {
  readonly forkBlock: number;
  readonly cycle: { readonly median: number; readonly max: number };
  readonly pricedUnits: number;
  /** Each measured decision with its own steps' gas. */
  readonly cycles: readonly {
    readonly gasUsed: number;
    readonly steps: Readonly<Record<string, { readonly gasUsed: number }>>;
  }[];
}

const SHOWN = 10;
const pct = (bps: number) => `${(bps / 100).toFixed(2)}%`;
const units = (n: bigint | number) => n.toLocaleString("en-US");
/** In HSK when it is worth writing so, in wei when it is a few wei (a fork's or a quiet testnet's price), as the
 *  decision page writes gas. */
const hsk = (wei: bigint) => (wei >= 10n ** 12n ? `${formatUnits(wei, 18, 6)} HSK` : `${units(wei)} wei`);
const quoteOf = (raw: bigint, decimals: number, symbol: string) => {
  const shown = formatUnits(raw, decimals, 4);
  return raw > 0n && /^0\.0+$/.test(shown) ? `< 0.0001 ${symbol}` : `≈ ${shown} ${symbol}`;
};
const shareOf = (c: CycleCost) => (c.shareBps === null ? "—" : c.shareUnderOneBps ? "< 0.01%" : pct(c.shareBps));

export function GasSection({
  costs,
  why,
  fork,
  source,
  quoteSymbol,
  quoteDecimals,
  lang,
}: {
  costs: GasCosts | null;
  why: string | null;
  fork: ForkGas | null;
  source: AnchorSource | null;
  quoteSymbol: string;
  quoteDecimals: number;
  lang: Lang;
}) {
  const s = costs?.summary ?? null;
  const any = s !== null && s.trades + s.refusals > 0;
  const ceiling = pct(GAS_SHARE_MAX_BPS);
  return (
    <section className="card" aria-labelledby="gas-title" data-testid="gas-section">
      <h2 id="gas-title" className="controls-title">
        {lang === "en" ? "What a decision costs" : "결정 하나의 비용"}
      </h2>
      {costs === null ? (
        <p className="banner refuse" role="status">
          {lang === "en"
            ? `The decisions' receipts could not be read just now${why === null ? "" : ` (${why})`}.`
            : `결정의 영수증을 지금 읽지 못했습니다${why === null ? "" : ` (${why})`}.`}
        </p>
      ) : !any ? (
        <p>
          {lang === "en"
            ? "No decision has settled on this chain yet, so there is no cost read from it."
            : "이 체인에서 아직 정산된 결정이 없어, 읽어 올 비용이 없습니다."}
        </p>
      ) : (
        <>
          <p>{usedLine(s, lang)}</p>
          <p>
            {s.worstShareBps === null
              ? lang === "en"
                ? `The agent may not trade when gas would take more than ${ceiling} of the trade.`
                : `가스가 거래의 ${ceiling}를 넘으면 에이전트는 거래할 수 없습니다.`
              : lang === "en"
                ? `The most any trade's gas took of its size: ${worst(costs)}. The agent may not trade when gas would take more than ${ceiling}.`
                : `어떤 거래든 가스가 거래 규모에서 차지한 최대 비율: ${worst(costs)}. 가스가 ${ceiling}를 넘으면 에이전트는 거래할 수 없습니다.`}
          </p>
          <CostTable
            costs={costs.costs.slice(-SHOWN)}
            quoteSymbol={quoteSymbol}
            quoteDecimals={quoteDecimals}
            lang={lang}
          />
        </>
      )}
      {fork === null || any ? null : (
        <p className="dm-source">
          {lang === "en"
            ? `Measured on a fork of HSK Chain testnet at block ${units(fork.forkBlock)}, not on this chain: one full decision used ${units(fork.cycle.max)} gas (${stepLine(fork, lang)}). The kernel had priced it at ${units(fork.pricedUnits)}.`
            : `이 체인이 아닌, 블록 ${units(fork.forkBlock)}의 HSK Chain 테스트넷 복사본에서 잰 값: 결정 하나가 가스 ${units(fork.cycle.max)}을 썼습니다(${stepLine(fork, lang)}). 커널은 ${units(fork.pricedUnits)}로 잡았습니다.`}
        </p>
      )}
      {source === null ? null : (
        <p className="dm-source">
          {lang === "en" ? "Read it from the chain yourself:" : "체인에서 직접 읽기:"}
          <code className="dm-command">{gasCommand(source)}</code>
        </p>
      )}
    </section>
  );
}

/** The largest share any trade's gas took, written as the table writes a share. */
function worst(costs: GasCosts | null): string {
  const trades = (costs?.costs ?? []).filter((c) => c.trade && c.shareBps !== null);
  if (trades.length === 0) return "—";
  const top = trades.reduce((a, b) => ((b.shareBps ?? 0) > (a.shareBps ?? 0) ? b : a));
  return shareOf(top);
}

function usedLine(s: GasCosts["summary"], lang: Lang): string {
  const parts: string[] = [];
  if (s.tradeGas !== null)
    parts.push(
      lang === "en"
        ? `a trade's decision (commit, reveal, swap, settle) used ${units(s.tradeGas)} gas${s.trades > 1 ? `, the median of ${s.trades}` : ""}`
        : `거래 결정 하나(약속, 공개, 스왑, 정산)는 가스 ${units(s.tradeGas)}을 썼습니다${s.trades > 1 ? `(${s.trades}건의 중앙값)` : ""}`,
    );
  if (s.refusalGas !== null)
    parts.push(
      lang === "en"
        ? `a refusal's (commit, reveal, settle) used ${units(s.refusalGas)}${s.refusals > 1 ? `, the median of ${s.refusals}` : ""}`
        : `거절 하나(약속, 공개, 정산)는 ${units(s.refusalGas)}을 썼습니다${s.refusals > 1 ? `(${s.refusals}건의 중앙값)` : ""}`,
    );
  if (lang === "ko") return `${parts.join(". ")}.`;
  const line = parts.join("; ");
  return `${line.charAt(0).toUpperCase()}${line.slice(1)}.`;
}

const STEP_NAMES: Readonly<Record<string, { en: string; ko: string }>> = {
  commit: { en: "commit", ko: "약속" },
  reveal: { en: "reveal", ko: "공개" },
  swap: { en: "swap", ko: "스왑" },
  settle: { en: "settle", ko: "정산" },
};

/** The dearest measured decision's own steps, which add up to the total shown beside them. */
function stepLine(fork: ForkGas, lang: Lang): string {
  const dearest = fork.cycles.reduce<ForkGas["cycles"][number] | null>(
    (a, c) => (a === null || c.gasUsed > a.gasUsed ? c : a),
    null,
  );
  if (dearest === null) return "";
  return ["commit", "reveal", "swap", "settle"]
    .filter((k) => dearest.steps[k] !== undefined)
    .map((k) => `${STEP_NAMES[k]?.[lang] ?? k} ${units(dearest.steps[k]?.gasUsed ?? 0)}`)
    .join(" · ");
}

function CostTable({
  costs,
  quoteSymbol,
  quoteDecimals,
  lang,
}: {
  costs: readonly CycleCost[];
  quoteSymbol: string;
  quoteDecimals: number;
  lang: Lang;
}) {
  const label = {
    kind: lang === "en" ? "Kind" : "종류",
    gas: lang === "en" ? "Gas" : "가스",
    paid: lang === "en" ? "Paid" : "지불",
    share: lang === "en" ? "Of the trade" : "거래 대비",
  };
  return (
    <div
      className="table-wrap"
      tabIndex={0}
      role="region"
      aria-label={lang === "en" ? "Gas by decision" : "결정별 가스"}
    >
      <table className="twin-table">
        <thead>
          <tr>
            <th scope="col">{lang === "en" ? "Decision" : "결정"}</th>
            <th scope="col">{label.kind}</th>
            <th scope="col">{label.gas}</th>
            <th scope="col">{label.paid}</th>
            <th scope="col">{label.share}</th>
          </tr>
        </thead>
        <tbody>
          {costs.map((c) => (
            <tr key={c.id}>
              <th scope="row">
                <a href={`/proof/decision/${c.id}`}>#{c.id}</a>
              </th>
              <td data-label={label.kind}>
                {c.trade ? (lang === "en" ? "trade" : "거래") : lang === "en" ? "refusal" : "거절"}
              </td>
              <td className="dm-figure" data-label={label.gas}>
                {units(c.gasUsed)}
              </td>
              <td className="dm-figure" data-label={label.paid}>
                {hsk(c.feeWei)}
                {c.feeQuote === null ? null : (
                  <span className="dm-source block">{quoteOf(c.feeQuote, quoteDecimals, quoteSymbol)}</span>
                )}
              </td>
              <td className="dm-figure" data-label={label.share}>
                {shareOf(c)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
