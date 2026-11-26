/**
 * Column charts (design system: Charts). Comparing discrete periods is columns: at most 24px wide,
 * rounded at the data end only, a 2px gap between neighbours, one baseline, one unit per chart.
 * Hover and keyboard focus show a cursor and a glass tooltip; every chart can be read as a table.
 */
import { useLayoutEffect, useRef, useState } from "react";
import { number } from "../format.ts";

/** One series: its name, its colour slot (by entity, never by rank) and its values. */
export interface Series {
  name: string;
  color: 1 | 2 | 3 | 4;
  values: number[];
}

/** Space around the plot for tick labels. */
const MARGIN = { left: 44, right: 8, top: 8, bottom: 22 };

/** A column chart over labelled periods, with a legend for two or more series. */
export function ColumnChart({
  labels,
  series,
  summary,
  format = number,
  height = 220,
}: {
  labels: string[];
  series: Series[];
  /** One sentence for screen readers, naming what the chart shows. */
  summary: string;
  format?: (value: number) => string;
  height?: number;
}) {
  const box = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [active, setActive] = useState<number | null>(null);

  // Draw at the container's real width
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    setWidth(element.clientWidth);
    return () => observer.disconnect();
  }, []);

  const all = series.flatMap((s) => s.values);
  const empty = all.every((value) => value === 0);
  const max = Math.max(...all, 1);
  const step = niceStep(max);
  const top = Math.ceil(max / step) * step;
  const plotWidth = Math.max(0, width - MARGIN.left - MARGIN.right);
  const band = labels.length ? plotWidth / labels.length : 0;
  const columnWidth = Math.max(
    2,
    Math.min(24, (band - 6 - 2 * (series.length - 1)) / series.length),
  );
  const base = height - MARGIN.bottom;
  const y = (value: number) =>
    MARGIN.top + (1 - value / top) * (base - MARGIN.top);

  // The tooltip follows the active period
  useLayoutEffect(() => {
    if (active === null || !tip.current) return;
    const center = MARGIN.left + active * band + band / 2;
    const left = center > width - 180 ? center - 170 : center + 12;
    tip.current.style.left = `${Math.max(0, left)}px`;
    tip.current.style.top = "8px";
  }, [active, band, width]);

  const ticks = Array.from(
    { length: Math.round(top / step) + 1 },
    (_, i) => i * step,
  );
  const labelEvery = Math.max(1, Math.ceil(labels.length / 6));

  return (
    <div className="chart-wrap">
      {series.length > 1 && (
        <div className="legend chart-legend">
          {series.map((s) => (
            <span key={s.name}>
              <i className={`sq c${s.color}`} />
              {s.name}
            </span>
          ))}
        </div>
      )}
      <div
        className={`chart chart-h${height}`}
        ref={box}
        role="img"
        aria-label={summary}
      >
        {empty ? (
          <div className="chart-empty">No usage yet this period.</div>
        ) : (
          width > 0 && (
            <svg
              viewBox={`0 0 ${width} ${height}`}
              tabIndex={0}
              aria-label={`${summary} Use the left and right arrow keys to read each period.`}
              onPointerMove={(event) => {
                const x =
                  event.clientX -
                  event.currentTarget.getBoundingClientRect().left;
                const index = Math.floor((x - MARGIN.left) / band);
                setActive(index >= 0 && index < labels.length ? index : null);
              }}
              onPointerLeave={() => setActive(null)}
              onFocus={() =>
                setActive((current) => current ?? labels.length - 1)
              }
              onBlur={() => setActive(null)}
              onKeyDown={(event) => {
                if (event.key === "ArrowLeft")
                  setActive((current) => Math.max(0, (current ?? 0) - 1));
                if (event.key === "ArrowRight")
                  setActive((current) =>
                    Math.min(labels.length - 1, (current ?? -1) + 1),
                  );
              }}
            >
              {ticks.map((value) => (
                <g key={value}>
                  {value > 0 && (
                    <line
                      x1={MARGIN.left}
                      x2={width - MARGIN.right}
                      y1={y(value)}
                      y2={y(value)}
                      className="grid-line"
                    />
                  )}
                  <text x={MARGIN.left - 8} y={y(value) + 4} textAnchor="end">
                    {format(value)}
                  </text>
                </g>
              ))}
              {active !== null && (
                <rect
                  x={MARGIN.left + active * band}
                  y={MARGIN.top}
                  width={band}
                  height={base - MARGIN.top}
                  className="cursor-band"
                />
              )}
              {labels.map((label, index) => {
                const groupWidth =
                  series.length * columnWidth + (series.length - 1) * 2;
                const start =
                  MARGIN.left + index * band + (band - groupWidth) / 2;
                return (
                  <g key={label}>
                    {series.map((s, si) => {
                      const value = s.values[index] ?? 0;
                      if (value <= 0) return null;
                      const x = start + si * (columnWidth + 2);
                      const topY = y(value);
                      const r = Math.min(4, base - topY, columnWidth / 2);
                      return (
                        <path
                          key={s.name}
                          className={`col c${s.color}`}
                          d={`M${x} ${base} V${topY + r} Q${x} ${topY} ${x + r} ${topY} H${x + columnWidth - r} Q${x + columnWidth} ${topY} ${x + columnWidth} ${topY + r} V${base} Z`}
                        />
                      );
                    })}
                    {index % labelEvery === 0 && (
                      <text
                        x={MARGIN.left + index * band + band / 2}
                        y={height - 4}
                        textAnchor="middle"
                      >
                        {label}
                      </text>
                    )}
                  </g>
                );
              })}
              <line
                x1={MARGIN.left}
                x2={width - MARGIN.right}
                y1={base}
                y2={base}
                className="baseline"
              />
            </svg>
          )
        )}
        <div
          className={`tip ${active !== null ? "on" : ""}`.trim()}
          ref={tip}
          aria-hidden="true"
        >
          {active !== null && (
            <>
              <div className="h">{labels[active]}</div>
              {series.map((s) => (
                <div className="r" key={s.name}>
                  <i className={`c${s.color}`} />
                  {s.name}
                  <b>{format(s.values[active] ?? 0)}</b>
                </div>
              ))}
            </>
          )}
        </div>
      </div>
      {!empty && (
        <details className="chart-table">
          <summary>Show as table</summary>
          <table className="tbl compact">
            <thead>
              <tr>
                <th scope="col">Period</th>
                {series.map((s) => (
                  <th scope="col" className="num" key={s.name}>
                    {s.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {labels.map((label, index) => (
                <tr key={label}>
                  <td>{label}</td>
                  {series.map((s) => (
                    <td className="num" key={s.name}>
                      {format(s.values[index] ?? 0)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </div>
  );
}

/** A round step so the axis has at most four gridlines. */
function niceStep(max: number): number {
  const rough = max / 4;
  const magnitude = 10 ** Math.floor(Math.log10(rough || 1));
  const steps = [1, 2, 2.5, 5, 10].map((m) => m * magnitude);
  return steps.find((s) => max / s <= 4) ?? 10 * magnitude;
}
