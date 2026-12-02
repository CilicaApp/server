/**
 * Page structure: the page header, panels (one level only, never nested), the stat strip, the
 * health row and key–value lists.
 */
import type { ReactNode } from "react";
import { Icon, type IconName } from "./icons.tsx";
import { Meter } from "./controls.tsx";
import type { Overview } from "../pages/types.ts";

/** Title, one line of context, and the page's actions (at most one primary). */
export function PageHeader({
  title,
  sub,
  actions,
}: {
  title: string;
  sub?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="pghead">
      <div>
        <h1>{title}</h1>
        {sub && <div className="sub">{sub}</div>}
      </div>
      {actions && <div className="end">{actions}</div>}
    </div>
  );
}

/** A panel on `bg-raised`. `span` places it on the 12-column grid. */
export function Panel({
  title,
  sub,
  end,
  span,
  children,
  flush,
  label,
}: {
  title?: ReactNode;
  sub?: ReactNode;
  end?: ReactNode;
  span?: 4 | 5 | 6 | 7 | 8 | 12;
  children: ReactNode;
  /** Content runs to the panel's edges (tables, lists). */
  flush?: boolean;
  label?: string;
}) {
  return (
    <section
      className={`panel ${span ? `c${span}` : ""} ${flush ? "panel-flush" : ""}`.trim()}
      aria-label={label}
    >
      {title && (
        <div className="panel-head">
          <h2>{title}</h2>
          {sub && <span className="sub">{sub}</span>}
          {end && <span className="end">{end}</span>}
        </div>
      )}
      {flush ? children : <div className="panel-body">{children}</div>}
    </section>
  );
}

// ---------- Stat strip ---------- //

/** One stat tile's data. The change is coloured by whether it's good, not by its direction. */
export interface StatTile {
  label: string;
  value: string;
  unit?: string;
  change?: {
    text: string;
    direction: "up" | "down" | "flat";
    good: boolean | null;
    against: string;
  };
  /** A note in place of a change, for values without history. */
  note?: string;
  trend?: number[];
  meter?: { percent: number; label: string };
}

/** Stat tiles in one panel split by hairlines; never a row of cards. */
export function StatStrip({
  tiles,
  loading,
}: {
  tiles: StatTile[];
  loading?: boolean;
}) {
  return (
    <section
      className="panel statpanel c12"
      aria-label="Key figures"
      aria-busy={loading || undefined}
    >
      <div className="stats">
        {tiles.map((tile) => (
          <div className="stat" key={tile.label}>
            <div className="k">{tile.label}</div>
            <div className="v">
              {loading ? (
                <span className="sk sk-value" aria-hidden="true" />
              ) : (
                <>
                  {tile.value}
                  {tile.unit && <small>{tile.unit}</small>}
                </>
              )}
            </div>
            {!loading && tile.change && (
              <div
                className={`delta ${tile.change.good === true ? "good" : tile.change.good === false ? "bad" : ""}`.trim()}
              >
                {tile.change.direction !== "flat" && (
                  <Icon
                    name={
                      tile.change.direction === "up" ? "arrow-up" : "arrow-down"
                    }
                  />
                )}
                {tile.change.text}
                <span>{tile.change.against}</span>
              </div>
            )}
            {!loading && tile.note && (
              <div className="delta">
                <span className="flush">{tile.note}</span>
              </div>
            )}
            {!loading && tile.meter && (
              <div className="meter-slot">
                <Meter percent={tile.meter.percent} label={tile.meter.label} />
              </div>
            )}
            {!loading && tile.trend && tile.trend.length > 1 && (
              <Sparkline points={tile.trend} />
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

/** Twelve points, the line in `chart-other` and the last point in `chart-1`. No axes. */
function Sparkline({ points }: { points: number[] }) {
  const width = 72;
  const height = 28;
  const pad = 3;
  const low = Math.min(...points);
  const high = Math.max(...points);
  const xy = points.map((value, index) => [
    pad + (index * (width - 2 * pad)) / (points.length - 1),
    height - pad - ((value - low) / (high - low || 1)) * (height - 2 * pad),
  ]);
  const path = xy
    .map(
      ([x, y], index) =>
        `${index ? "L" : "M"}${x!.toFixed(1)} ${y!.toFixed(1)}`,
    )
    .join(" ");
  const [lastX, lastY] = xy[xy.length - 1]!;
  return (
    <svg
      className="spark"
      viewBox={`0 0 ${width} ${height}`}
      aria-hidden="true"
    >
      <path d={path} className="spark-line" />
      <circle cx={lastX} cy={lastY} r="3" className="spark-dot" />
    </svg>
  );
}

// ---------- Health ---------- //

/** A service's health state, as the server reports it. */
export type HealthStatus = "healthy" | "degraded" | "down" | "not_set_up";

/** The icon and colour for each health state, so status never relies on colour alone. */
export const HEALTH: Record<
  HealthStatus,
  { icon: IconName; className: string; word: string }
> = {
  healthy: { icon: "ok", className: "ok", word: "Healthy" },
  degraded: { icon: "warn", className: "warn", word: "Degraded" },
  down: { icon: "down", className: "bad", word: "Down" },
  not_set_up: { icon: "pause", className: "neu", word: "Not set up" },
};

/** Names for the services the overview reports on. */
export const SERVICE_NAMES: Record<
  Overview["health"][number]["service"],
  string
> = {
  api: "API",
  realtime: "Realtime",
  workers: "Workers",
  database: "Database",
  storage: "Storage",
  transcription: "Transcription",
  ai: "AI gateway",
};

/**
 * The worst state among the services that are set up, in words: names the service when only one
 * is unwell ("Storage is degraded"), counts them otherwise.
 */
export function healthSummary(overview: Overview): {
  status: HealthStatus;
  text: string;
} {
  for (const status of ["down", "degraded"] as const) {
    const unwell = overview.health.filter((cell) => cell.status === status);
    const verb = status === "down" ? "down" : "degraded";
    if (unwell.length === 1)
      return {
        status,
        text: `${SERVICE_NAMES[unwell[0]!.service]} is ${verb}`,
      };
    if (unwell.length > 1)
      return { status, text: `${unwell.length} services are ${verb}` };
  }
  return { status: "healthy", text: "All services healthy" };
}

/**
 * The three ridges drawn quietly along the foot of a surface: the sign-in ground and Home's
 * masthead.
 */
export function Ridges() {
  return (
    <svg
      className="ridges"
      viewBox="0 0 600 180"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <path
        className="r1"
        d="M0 120 L80 92 L160 110 L250 78 L340 104 L430 82 L520 100 L600 86 V180 H0Z"
      />
      <path
        className="r2"
        d="M0 146 L100 122 L190 138 L280 116 L380 136 L470 118 L600 132 V180 H0Z"
      />
      <path
        className="r3"
        d="M0 170 L120 152 L220 164 L330 148 L440 162 L540 150 L600 158 V180 H0Z"
      />
    </svg>
  );
}

// ---------- Key–value lists ---------- //

/** A titled group inside a drawer, split from the next by a hairline. Never a panel. */
export function DrawerSection({
  title,
  end,
  children,
}: {
  title: string;
  end?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="dsec">
      <h3>
        {title}
        {end && <span className="end">{end}</span>}
      </h3>
      {children}
    </div>
  );
}

/** A key–value list. */
export function KeyValues({ items }: { items: Array<[string, ReactNode]> }) {
  return (
    <dl className="kv">
      {items.map(([key, value]) => (
        <div className="kv-row" key={key}>
          <dt>{key}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Inline code: environment variables, endpoints. */
export function Code({ children }: { children: ReactNode }) {
  return <code className="code-inline">{children}</code>;
}
