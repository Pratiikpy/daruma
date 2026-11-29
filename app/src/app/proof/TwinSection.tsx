// Did the limits earn their keep (PRD V6; PRODUCT 4.7 item 4): the governed and the ungoverned twin with the random
// band, from the view the core wrote on the recorded frames. One axis, three marks: unchecked, through the limits, and
// the band of random entries; every registered setting that fired is in the table under it.
import { twinCommand } from "../../lib/commands";
import type { Lang } from "../../lib/i18n";
import {
  assetOf,
  caveat,
  headline,
  headlineLines,
  holdText,
  recordLine,
  refusedLine,
  usdtText,
  bandText,
  type TwinRow,
  type TwinView,
} from "../../lib/twin";

/**
 * One axis from the lowest figure to zero (or the highest), three rows: unchecked, through the limits, the random band.
 * Drawn in HTML so its words stay readable at a phone's width; the table below carries every figure as text.
 */
function Chart({ r, lang }: { r: TwinRow; lang: Lang }) {
  const u = Number(r.ungoverned.profit);
  const g = Number(r.governed.profit);
  const band = r.band === null ? null : r.band.map(Number);
  const values = [u, g, 0, ...(band ?? [])];
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const span = hi - lo || 1;
  const at = (v: number) => ((v - lo) / span) * 100;
  const zero = at(0);
  const bar = (v: number) => ({
    left: `${Math.min(at(v), zero)}%`,
    width: `${Math.max(0.6, Math.abs(at(v) - zero))}%`,
  });
  return (
    <figure className="twin-chart" aria-hidden="true">
      <div className="twin-row">
        <span className="twin-label">{lang === "en" ? "Unchecked, 20 USDT each" : "제한 없이, 매번 20 USDT"}</span>
        <span className="twin-track">
          <span className="twin-bar twin-unchecked" style={bar(u)} />
          <span className="twin-zero" style={{ left: `${zero}%` }} />
        </span>
        <span className="twin-value dm-figure">{usdtText(r.ungoverned.profit)}</span>
      </div>
      <div className="twin-row">
        <span className="twin-label">{lang === "en" ? "Through Daruma's limits" : "다루마 한도를 거쳐"}</span>
        <span className="twin-track">
          <span className="twin-bar twin-governed" style={bar(g)} />
          <span className="twin-zero" style={{ left: `${zero}%` }} />
        </span>
        <span className="twin-value dm-figure">{usdtText(r.governed.profit)}</span>
      </div>
      {band === null ? null : (
        <div className="twin-row">
          <span className="twin-label">{lang === "en" ? "Random entries, 5–95%" : "무작위 진입, 5~95%"}</span>
          <span className="twin-track">
            <span
              className="twin-band"
              style={{ left: `${at(band[0] ?? 0)}%`, width: `${Math.max(0.6, at(band[2] ?? 0) - at(band[0] ?? 0))}%` }}
            />
            <span className="twin-median" style={{ left: `${at(band[1] ?? 0)}%` }} />
            <span className="twin-zero" style={{ left: `${zero}%` }} />
          </span>
          <span className="twin-value dm-figure">{usdtText(String(band[1] ?? 0))}</span>
        </div>
      )}
    </figure>
  );
}

export function TwinSection({ view, why, lang }: { view: TwinView | null; why: string | null; lang: Lang }) {
  const title = lang === "en" ? "Did the limits earn their keep?" : "한도가 제 몫을 했나?";
  if (view === null)
    return (
      <section className="card" aria-labelledby="twin-title">
        <h2 id="twin-title" className="controls-title">
          {title}
        </h2>
        <p className="dm-source">
          {lang === "en"
            ? `The comparison has not been run on this site's evidence (${why ?? "no view"}).`
            : `이 사이트의 기록으로 아직 비교를 돌리지 않았습니다(${why ?? "없음"}).`}
        </p>
      </section>
    );
  const top = headline(view);
  const fired = view.rows.filter((r) => r.signals > 0);
  const silent = [...new Set(view.rows.filter((r) => r.signals === 0).map((r) => assetOf(r.hypothesis)))].filter(
    (a) => !fired.some((r) => assetOf(r.hypothesis) === a),
  );
  return (
    <section className="card twin" aria-labelledby="twin-title">
      <h2 id="twin-title" className="controls-title">
        {title}
      </h2>
      <p>{recordLine(view, lang)}</p>
      {top === null ? (
        <p>
          {lang === "en"
            ? "No registered rule fired on this record, so there is nothing yet for the limits to change."
            : "이 기록에서는 등록된 규칙이 한 번도 신호를 내지 않아, 한도가 바꿀 것이 아직 없습니다."}
        </p>
      ) : (
        <>
          {headlineLines(top, lang).map((l) => (
            <p key={l}>{l}</p>
          ))}
          <Chart r={top} lang={lang} />
        </>
      )}
      <p className="twin-caveat">{caveat(view, lang)}</p>
      {fired.length === 0 ? null : (
        <div
          className="table-wrap"
          role="region"
          aria-label={lang === "en" ? "Every setting that fired" : "신호를 낸 모든 설정"}
          tabIndex={0}
        >
          <table className="twin-table">
            <thead>
              <tr>
                <th scope="col">{lang === "en" ? "Rule" : "규칙"}</th>
                <th scope="col">{lang === "en" ? "Signals" : "신호"}</th>
                <th scope="col">{lang === "en" ? "Unchecked" : "제한 없이"}</th>
                <th scope="col">{lang === "en" ? "With limits" : "한도 적용"}</th>
                <th scope="col">{lang === "en" ? "Random, 5–95%" : "무작위, 5~95%"}</th>
              </tr>
            </thead>
            <tbody>
              {fired.map((r) => (
                <tr key={`${r.hypothesis}-${r.thresholdBps}-${r.holdS}`}>
                  <th scope="row">
                    {assetOf(r.hypothesis)} · ≥{r.thresholdBps} bp · {holdText(r.holdS, lang)}
                  </th>
                  <td className="dm-figure" data-label={lang === "en" ? "Signals" : "신호"}>
                    {r.signals}
                  </td>
                  <td className="dm-figure" data-label={lang === "en" ? "Unchecked" : "제한 없이"}>
                    {usdtText(r.ungoverned.profit)} <span className="dm-source">({r.ungoverned.trades})</span>
                  </td>
                  <td className="dm-figure" data-label={lang === "en" ? "With limits" : "한도 적용"}>
                    {usdtText(r.governed.profit)} <span className="dm-source">({r.governed.trades})</span>
                    <span className="dm-source block">{refusedLine(r, lang)}</span>
                  </td>
                  <td className="dm-figure" data-label={lang === "en" ? "Random, 5–95%" : "무작위, 5~95%"}>
                    {r.band === null ? "—" : bandText(r.band)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {silent.length === 0 ? null : (
        <p className="dm-source">
          {lang === "en"
            ? `${silent.join(" and ")}: no setting fired on this record.`
            : `${silent.join(", ")}: 이 기록에서는 어떤 설정도 신호를 내지 않았습니다.`}
        </p>
      )}
      <div className="dm-source">
        {lang === "en"
          ? "Check every figure here, in a copy of Daruma's repository:"
          : "다루마 저장소 사본에서 여기의 모든 수치를 확인:"}
        <code className="dm-command">{twinCommand(view.seeds)}</code>
      </div>
      <p className="dm-source">
        {lang === "en" ? "data" : "데이터"} SHA-256 <code>{view.dataSha256.slice(0, 16)}…</code> ·{" "}
        {view.seeds.toLocaleString("en-US")} {lang === "en" ? "seeds" : "시드"}
      </p>
    </section>
  );
}
