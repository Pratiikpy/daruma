"use client";
/**
 * A line chart drawn from the server's readings (PRD C7, F45), to the dataviz rules: one axis; 2px lines with round
 * joins; an end dot of radius 4 with a 2px ring in the surface colour; hairline solid grid in a recessive tone; the end
 * value labelled, never every point; a legend with line keys for two series, none for one; text in text tokens, never
 * the series colour; a crosshair that snaps to the nearest reading, with one tooltip for every series, on pointer and
 * keyboard alike; and a table view, so nothing depends on hovering or on colour.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { Chart } from "../lib/answer/chart";

type Lang = "en" | "ko";

/** Drawn at the width it is shown at, so its text stays at its own size on a phone and on a wide screen. */
const DEFAULT_W = 640;
/** Room for the axis and the end labels; less of it on a phone, where the plot needs the width. */
const padFor = (w: number) =>
  w < 480 ? { top: 16, right: 68, bottom: 28, left: 44 } : { top: 16, right: 92, bottom: 28, left: 56 };
const COLORS = ["var(--dm-series1)", "var(--dm-series2)"] as const;

/** Clean ticks: a step of 1, 2 or 5 times a power of ten, about four of them across the range. */
function ticks(lo: number, hi: number): number[] {
  if (lo === hi) return [lo];
  const raw = (hi - lo) / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

const timeOf = (t: number) => new Date(t * 1000).toISOString().slice(11, 16) + " UTC";
/** The axis's own time: the hour and minute; UTC is said in the tooltip and the table. */
const clockOf = (t: number) => new Date(t * 1000).toISOString().slice(11, 16);

export function LineChart({ chart, lang }: { chart: Chart; lang: Lang }) {
  const id = useId();
  const svg = useRef<SVGSVGElement>(null);
  const plot = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(DEFAULT_W);
  useEffect(() => {
    const el = plot.current;
    if (el === null) return;
    const ro = new ResizeObserver(([e]) => {
      if (e !== undefined) setW(Math.max(260, Math.round(e.contentRect.width)));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const H = W < 480 ? 200 : 240;
  const PAD = padFor(W);
  const narrow = W < 480;
  const [at, setAt] = useState<number | null>(null);
  const all = chart.series.flatMap((s) => s.points);
  const t0 = Math.min(...all.map((p) => p.time));
  const t1 = Math.max(...all.map((p) => p.time));
  const lo0 = Math.min(...all.map((p) => p.value));
  const hi0 = Math.max(...all.map((p) => p.value));
  // a flat line still gets a band to sit in
  const pad = (hi0 - lo0) * 0.08 || Math.abs(hi0) * 0.01 || 1;
  const lo = lo0 - pad;
  const hi = hi0 + pad;
  const x = (t: number) => PAD.left + ((t - t0) / Math.max(1, t1 - t0)) * (W - PAD.left - PAD.right);
  const y = (v: number) => PAD.top + (1 - (v - lo) / (hi - lo)) * (H - PAD.top - PAD.bottom);
  const fmt = (v: number) =>
    v.toLocaleString("en-US", { minimumFractionDigits: chart.places, maximumFractionDigits: chart.places });
  const grid = useMemo(() => ticks(lo, hi), [lo, hi]);
  // a tick is written with as many places as its step needs: 77.5, not 77.500000
  const step = grid.length > 1 ? Math.abs((grid[1] ?? 0) - (grid[0] ?? 0)) : 1;
  const tickPlaces = Math.min(chart.places, Math.max(0, -Math.floor(Math.log10(step) + 1e-9)));
  const tickText = (v: number) =>
    v.toLocaleString("en-US", { minimumFractionDigits: tickPlaces, maximumFractionDigits: tickPlaces });
  const times = chart.series[0]?.points.map((p) => p.time) ?? [];

  /** The reading nearest the pointer, by time. */
  function nearest(clientX: number): number | null {
    const box = svg.current?.getBoundingClientRect();
    if (box === undefined || times.length === 0) return null;
    const t = t0 + ((((clientX - box.left) / box.width) * W - PAD.left) / (W - PAD.left - PAD.right)) * (t1 - t0);
    let best = 0;
    for (let i = 1; i < times.length; i++) {
      if (Math.abs((times[i] ?? 0) - t) < Math.abs((times[best] ?? 0) - t)) best = i;
    }
    return best;
  }
  function onMove(e: PointerEvent<SVGSVGElement>) {
    setAt(nearest(e.clientX));
  }
  function onKey(e: KeyboardEvent<SVGSVGElement>) {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const n = times.length;
    setAt((i) => Math.max(0, Math.min(n - 1, (i ?? n - 1) + (e.key === "ArrowRight" ? 1 : -1))));
  }
  const t = at === null ? null : (times[at] ?? null);

  return (
    <figure className="chart" aria-labelledby={`${id}-t`}>
      <figcaption id={`${id}-t`} className="chart-title">
        {chart.title[lang]}
      </figcaption>
      {chart.series.length > 1 && (
        <ul className="chart-legend">
          {chart.series.map((s, i) => (
            <li key={s.name.en}>
              <svg width="18" height="6" aria-hidden="true">
                <line x1="1" y1="3" x2="17" y2="3" stroke={COLORS[i]} strokeWidth="2" strokeLinecap="round" />
              </svg>
              {s.name[lang]}
            </li>
          ))}
        </ul>
      )}
      <div className="chart-plot" ref={plot}>
        <svg
          ref={svg}
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={`${chart.title[lang]}. ${lang === "en" ? "Use the arrow keys to read each point." : "화살표 키로 각 지점을 읽을 수 있습니다."}`}
          tabIndex={0}
          onPointerMove={onMove}
          onPointerLeave={() => setAt(null)}
          onKeyDown={onKey}
          onBlur={() => setAt(null)}
        >
          {grid.map((g) => (
            <g key={g}>
              <line x1={PAD.left} x2={W - PAD.right} y1={y(g)} y2={y(g)} className="chart-grid" />
              <text x={PAD.left - 8} y={y(g)} className="chart-axis" textAnchor="end" dominantBaseline="middle">
                {tickText(g)}
              </text>
            </g>
          ))}
          <text x={PAD.left} y={H - 8} className="chart-axis">
            {clockOf(t0)}
          </text>
          <text x={W - PAD.right} y={H - 8} className="chart-axis" textAnchor="end">
            {clockOf(t1)}
          </text>
          {chart.series.map((s, i) => {
            const d = s.points
              .map((p, j) => `${j === 0 ? "M" : "L"}${x(p.time).toFixed(1)},${y(p.value).toFixed(1)}`)
              .join("");
            const end = s.points.at(-1);
            return (
              <g key={s.name.en}>
                <path
                  d={d}
                  fill="none"
                  stroke={COLORS[i]}
                  strokeWidth="2"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
                {end && (
                  <>
                    <circle
                      cx={x(end.time)}
                      cy={y(end.value)}
                      r="4"
                      fill={COLORS[i]}
                      stroke="var(--dm-surface)"
                      strokeWidth="2"
                    />
                    <text x={x(end.time) + 10} y={y(end.value)} className="chart-end" dominantBaseline="middle">
                      {fmt(end.value)}
                    </text>
                  </>
                )}
              </g>
            );
          })}
          {t !== null && <line x1={x(t)} x2={x(t)} y1={PAD.top} y2={H - PAD.bottom} className="chart-crosshair" />}
        </svg>
        {t !== null && at !== null && (
          <div
            className={narrow ? "chart-tip wide" : "chart-tip"}
            role="status"
            style={narrow ? {} : x(t) > W / 2 ? { right: `${W - x(t) + 8}px` } : { left: `${x(t) + 8}px` }}
          >
            <div className="dm-source">
              {timeOf(t)} · {lang === "en" ? "block" : "블록"} {chart.series[0]?.points[at]?.block}
            </div>
            {chart.series.map((s, i) => {
              const p = s.points.find((q) => q.time === t);
              return p === undefined ? null : (
                <div key={s.name.en} className="chart-tip-row">
                  <svg width="12" height="4" aria-hidden="true">
                    <line x1="1" y1="2" x2="11" y2="2" stroke={COLORS[i]} strokeWidth="2" strokeLinecap="round" />
                  </svg>
                  <strong className="dm-figure">{fmt(p.value)}</strong> <span>{s.name[lang]}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
      <details className="chart-table">
        <summary>{lang === "en" ? "Show the readings as a table" : "기록을 표로 보기"}</summary>
        <table>
          <thead>
            <tr>
              <th scope="col">{lang === "en" ? "Block" : "블록"}</th>
              <th scope="col">{lang === "en" ? "Time" : "시각"}</th>
              {chart.series.map((s) => (
                <th key={s.name.en} scope="col" className="r">
                  {s.name[lang]} ({chart.unit})
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(chart.series[0]?.points ?? []).map((p) => (
              <tr key={p.block}>
                <td className="dm-figure">{p.block}</td>
                <td className="dm-figure">{timeOf(p.time)}</td>
                {chart.series.map((s) => {
                  const q = s.points.find((r) => r.block === p.block);
                  return (
                    <td key={s.name.en} className="r dm-figure">
                      {q === undefined ? "—" : fmt(q.value)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}
