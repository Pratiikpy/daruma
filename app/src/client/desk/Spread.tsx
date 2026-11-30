"use client";
/**
 * The spread watch (PRD D1, PRODUCT 4.4 item 5): for each mainnet HSKSwap pool, its price against the world's, the gap,
 * what trading it costs (the pool's fee and price impact on both legs, and gas), the edge left after costs, expected
 * and in the worst case, the cause the recorder gives, the verdict on the hypothesis that would make it tradable, and
 * the action. Every figure is the core's (`pool_costs`), from the frame named here, and reproducible from it.
 */
import { spreadCommand } from "../../lib/commands";
import { causeText, stateText } from "../../lib/desk/causes";
import type { Lang } from "../../lib/i18n";
import type { ArbView, SpreadView } from "../../server/desk";
import { ASSET_OF, bi, round, timeUtc } from "./shared";

const T = {
  // the scrolling region inside the section is named apart from it: two landmarks must not share a name
  table: bi("Spread watch table, scrolls sideways", "가격 차이 관찰 표, 옆으로 스크롤"),
  title: bi("Spread watch", "가격 차이 관찰"),
  pool: bi("Pool", "풀"),
  hsk: bi("HSKSwap", "HSKSwap"),
  world: bi("World", "외부"),
  gap: bi("Gap", "차이"),
  cost: bi("Round-trip cost", "왕복 비용"),
  edge: bi("Edge after costs", "비용 차감 후 기대 수익"),
  cause: bi("Cause", "원인"),
  test: bi("Hypothesis", "가설"),
  action: bi("Action", "행동"),
  none: bi(
    "Exchange prices unavailable: the recorder has not written a spread view here.",
    "거래소 가격 없음: 기록기가 아직 가격 차이 보기를 쓰지 않았습니다.",
  ),
  stale: bi("stale", "오래됨"),
  worst: bi("worst case", "최악의 경우"),
  noVerdicts: bi("research record not verified; no verdict used", "연구 기록이 검증되지 않아 판정을 쓰지 않음"),
};

const ACTION: Readonly<Record<string, { glyph: string; word: { en: string; ko: string }; tone: string }>> = {
  trade: { glyph: "✓", word: bi("Trade", "거래"), tone: "allow" },
  watch: { glyph: "◇", word: bi("Watch", "관찰"), tone: "muted" },
  "stand down": { glyph: "○", word: bi("Stand down", "대기"), tone: "muted" },
};

const OUTCOME: Readonly<Record<string, { en: string; ko: string }>> = {
  "insufficient data": bi("unproven: insufficient data", "미검증: 데이터 부족"),
  survived: bi("survived its kill tests", "기각 시험 통과"),
  killed: bi("killed by its tests", "시험에서 기각됨"),
  interim: bi("interim pass, not yet final", "중간 통과, 아직 확정 아님"),
};

type Row = Record<string, unknown>;
const s = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
const leg = (r: Row, k: "buy" | "sell", f: string): string => s((r[k] as Row | undefined)?.[f]);

export function Spread({
  view,
  why,
  lang,
  nowMs,
  staleMs,
}: {
  view: SpreadView | null;
  why: string | null;
  lang: Lang;
  nowMs: number;
  staleMs: number;
}) {
  const ageMs = view === null ? null : nowMs - view.atMs;
  return (
    <section className="card desk-spread" aria-labelledby="spread-title">
      <div className="section-head">
        <h2 id="spread-title" className="controls-title">
          {T.title[lang]}
        </h2>
        {view === null ? null : (
          <span className={`dm-source ${ageMs !== null && ageMs > staleMs ? "refuse" : ""}`}>
            {lang === "en" ? "recorded on mainnet" : "메인넷에서 기록"} · {timeUtc(Math.floor(view.atMs / 1_000))}
            {ageMs !== null && ageMs > staleMs ? ` · ${T.stale[lang]} (${Math.round(ageMs / 60_000)} min)` : ""} · frame{" "}
            <span title={view.frame}>{view.frame.slice(0, 12)}…</span> · bp ={" "}
            {lang === "en" ? "basis points" : "베이시스 포인트"}
          </span>
        )}
      </div>
      {view === null ? (
        <p className="empty">
          {T.none[lang]}
          {why === null ? "" : ` (${why})`}
        </p>
      ) : (
        <>
          {view.registry.verified ? null : <p className="banner risk">{T.noVerdicts[lang]}</p>}
          {(() => {
            if (view.rows.length === 0 || view.rows.some((r) => r.action !== "stand down")) return null;
            const widest = [...view.rows].sort(
              (a, b) => Math.abs(Number(b.premium_bps)) - Math.abs(Number(a.premium_bps)),
            )[0];
            if (widest === undefined) return null;
            const gap = Math.abs(Number(widest.premium_bps)).toFixed(0);
            const cost = Number(widest.round_trip_bps).toFixed(0);
            const name = `${ASSET_OF[s(widest.world)] ?? s(widest.world)} / USDT`;
            return (
              <p className="empty">
                {lang === "en"
                  ? `No gap is larger than the cost of trading it. The largest is ${name}: ${gap} bp against a round trip of ${cost} bp.`
                  : `거래 비용보다 큰 가격 차이가 없습니다. 가장 큰 것은 ${name}: 왕복 비용 ${cost}bp 대비 ${gap}bp.`}
              </p>
            );
          })()}
          <div
            className="table-wrap"
            // a table wider than a phone scrolls sideways; the keyboard must reach it too
            tabIndex={0}
            role="region"
            aria-label={T.table[lang]}
          >
            <table className="spread">
              <thead>
                <tr>
                  <th>{T.pool[lang]}</th>
                  <th className="r">{T.hsk[lang]}</th>
                  <th className="r">{T.world[lang]}</th>
                  <th className="r">{T.gap[lang]}</th>
                  <th className="r">{T.cost[lang]}</th>
                  <th className="r">{T.edge[lang]}</th>
                  <th>{T.cause[lang]}</th>
                  <th>{T.test[lang]}</th>
                  <th>{T.action[lang]}</th>
                </tr>
              </thead>
              <tbody>
                {view.rows.map((r) => {
                  const world = s(r.world);
                  const gap = Number(r.premium_bps);
                  const buyEdge = Number(r.edge_buy_bps);
                  const sellEdge = Number(r.edge_sell_bps);
                  const best = buyEdge >= sellEdge ? "buy" : "sell";
                  const edge = Math.max(buyEdge, sellEdge);
                  const worst = Number(best === "buy" ? r.edge_buy_worst_bps : r.edge_sell_worst_bps);
                  const fee = Number(leg(r, "buy", "fee_bps")) + Number(leg(r, "sell", "fee_bps"));
                  const impact = Number(leg(r, "buy", "impact_bps")) + Number(leg(r, "sell", "impact_bps"));
                  const gas = Number(leg(r, "buy", "gas_bps")) + Number(leg(r, "sell", "gas_bps"));
                  const a = ACTION[s(r.action)] ?? { glyph: "?", word: bi(s(r.action), s(r.action)), tone: "" };
                  const h = r.hypothesis as Row | null;
                  return (
                    <tr key={s(r.pool)}>
                      <th scope="row">
                        {ASSET_OF[world] ?? world} / USDT
                        <span className="dm-source block">
                          {lang === "en" ? `${s(r.size_quote)} USDT a trade` : `거래당 ${s(r.size_quote)} USDT`}
                        </span>
                      </th>
                      <td className="r dm-figure" data-label={T.hsk[lang]}>
                        <span className="cell">{round(s(r.pool_mid), world === "HSK" ? 5 : 2)}</span>
                      </td>
                      <td className="r dm-figure" data-label={T.world[lang]}>
                        <span className="cell">
                          {round(s(r.world_mid), world === "HSK" ? 5 : 2)}
                          <span className="dm-source block">{stateText(s(r.world_state), lang)}</span>
                        </span>
                      </td>
                      <td className="r dm-figure" data-label={T.gap[lang]}>
                        <span className="cell">
                          {gap > 0 ? "+" : ""}
                          {gap.toFixed(0)} bp
                        </span>
                      </td>
                      <td className="r dm-figure" data-label={T.cost[lang]}>
                        <span className="cell">
                          {Number(r.round_trip_bps).toFixed(0)} bp
                          <span className="dm-source block">
                            {lang === "en" ? "fee" : "수수료"} {fee.toFixed(0)} · {lang === "en" ? "impact" : "영향"}{" "}
                            {impact.toFixed(1)} · gas {gas.toFixed(0)}
                          </span>
                        </span>
                      </td>
                      <td className={`r dm-figure ${edge > 0 ? "gain" : "loss"}`} data-label={T.edge[lang]}>
                        <span className="cell">
                          {edge > 0 ? "▲" : "▼"} {edge.toFixed(0)} bp
                          <span className="dm-source block">
                            {best === "buy" ? (lang === "en" ? "buying" : "매수") : lang === "en" ? "selling" : "매도"}{" "}
                            · {T.worst[lang]} {worst.toFixed(0)}
                          </span>
                        </span>
                      </td>
                      <td data-label={T.cause[lang]}>
                        <span className="cell">
                          {(Array.isArray(r.causes) ? (r.causes as string[]) : [s(r.cause)])
                            .map((c) => causeText(c, lang))
                            .join("; ")}
                        </span>
                      </td>
                      <td data-label={T.test[lang]}>
                        <span className="cell">
                          {h === null ? "—" : (OUTCOME[s(h.outcome)] ?? bi(s(h.outcome), s(h.outcome)))[lang]}
                        </span>
                      </td>
                      <td className={a.tone} data-label={T.action[lang]}>
                        <span className="cell">
                          <span aria-hidden="true">{a.glyph}</span> {a.word[lang]}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {view.skipped.length === 0 ? null : (
            <p className="dm-source">
              {lang === "en" ? "Not priced in this frame: " : "이 프레임에서 가격 없음: "}
              {view.skipped.map((x) => `${x.pool.slice(0, 8)}… (${x.why})`).join(", ")}
            </p>
          )}
          <Arbitrage arb={view.arb ?? null} lang={lang} />
          <p className="dm-source">
            {lang === "en"
              ? "Reproduce any figure, in a copy of Daruma's repository: "
              : "다루마 저장소 사본에서 어떤 수치든 재현: "}
            <code className="dm-command">{spreadCommand(view.atMs)}</code>
          </p>
        </>
      )}
    </section>
  );
}

const GAS_MARGIN_BPS = 5_000;
const usdt = (units: number): string =>
  (units / 1e6).toLocaleString("en-US", { minimumFractionDigits: 6, maximumFractionDigits: 6 });

/** The arbitrage the agent would take at this block (PRD T3): the best direction between two venues, against its gas. */
function Arbitrage({ arb, lang }: { arb: ArbView | null; lang: Lang }) {
  if (arb === null) return null;
  const head = lang === "en" ? "Arbitrage across DEXs" : "DEX 간 차익거래";
  if (arb.gasQuote === null || arb.missing.length > 0) {
    return (
      <p className="dm-source" data-testid="arb">
        {head}: {lang === "en" ? "not priced in this frame" : "이 프레임에서 계산 안 됨"}
        {arb.missing.length > 0 ? ` (${arb.missing.join(", ")})` : ""}
      </p>
    );
  }
  const gas = `${usdt(arb.gasQuote)} USDT`;
  if (arb.best === null) {
    return (
      <p className="empty" data-testid="arb">
        {head}:{" "}
        {lang === "en"
          ? `none. No route between the ${arb.directions} directions returns more than it takes; gas would be ${gas}.`
          : `없음. ${arb.directions}개 방향 중 넣은 것보다 더 돌려주는 경로가 없습니다. 가스 ${gas}.`}
      </p>
    );
  }
  const b = arb.best;
  // the kernel's edge gate: the profit must clear the gas by half again (kernel/arb.py, ArbPolicy.gas_margin_bps)
  const pays = b.gross > arb.gasQuote + Math.floor((arb.gasQuote * GAS_MARGIN_BPS) / 10_000);
  return (
    <p className={pays ? "banner" : "empty"} data-testid="arb">
      {head}:{" "}
      {lang === "en"
        ? `the best is to buy on ${b.buy} and sell on ${b.sell}: ${usdt(b.amountIn)} USDT in returns ${usdt(b.gross)} USDT more, against gas of ${gas}. ${pays ? "It clears gas with the kernel's 50% margin: the agent takes it." : "It does not clear gas with the kernel's 50% margin, so the agent stands down."}`
        : `최선은 ${b.buy}에서 사서 ${b.sell}에서 파는 것: ${usdt(b.amountIn)} USDT를 넣으면 ${usdt(b.gross)} USDT가 더 돌아오고, 가스는 ${gas}. ${pays ? "커널의 50% 여유를 두고 가스를 넘으므로 에이전트가 실행합니다." : "커널의 50% 여유를 두고 가스를 넘지 못해 에이전트는 대기합니다."}`}
    </p>
  );
}
