/**
 * Overview: health of each service, the key figures, sign-ups by week, what needs a person, usage
 * this month and the latest admin activity.
 */
import { api } from "../api.ts";
import { bytes, date, hours, number } from "../format.ts";
import { useLoad } from "../hooks.ts";
import { followLink, navigate } from "../../../web/client/router.ts";
import { useAdmin } from "../session.tsx";
import { ColumnChart } from "../ui/charts.tsx";
import { Alert, Count, State } from "../ui/controls.tsx";
import { Icon, type IconName } from "../ui/icons.tsx";
import {
  HealthRow,
  PageHeader,
  Panel,
  type StatTile,
  StatStrip,
} from "../ui/layout.tsx";
import { AuditList, type AuditPage as AuditData } from "./audit.tsx";
import type { Overview, UsageSummary } from "./types.ts";

/** Names for the health row's services. */
const SERVICE_NAMES: Record<Overview["health"][number]["service"], string> = {
  api: "API",
  realtime: "Realtime",
  workers: "Workers",
  database: "Database",
  storage: "Storage",
  transcription: "Transcription",
  ai: "AI gateway",
};

/** One thing that needs a person, worst first. */
interface Attention {
  icon: IconName;
  tone: "bad" | "warn" | "neu";
  title: string;
  detail: string;
  path: string;
  label: string;
}

/** The overview page. The shell loads the overview data once a minute and shares it. */
export function OverviewPage({
  overview,
  welcome,
}: {
  overview: Overview | null;
  welcome: boolean;
}) {
  const { access } = useAdmin();
  const usage = useLoad(
    () =>
      access.can("usage:read")
        ? api.get<UsageSummary>("/usage")
        : Promise.resolve(null),
    [],
  );
  const activity = useLoad(
    () =>
      access.can("audit:read")
        ? api.get<AuditData>("/audit?limit=5")
        : Promise.resolve(null),
    [],
  );

  // Key figures
  const weeks = overview?.signUps ?? [];
  const thisWeek = weeks[weeks.length - 1]?.count ?? 0;
  const lastWeek = weeks[weeks.length - 2]?.count ?? 0;
  const total = overview?.counts.accounts ?? 0;
  const cumulative = weeks.map(
    (_, index) =>
      total - weeks.slice(index + 1).reduce((sum, week) => sum + week.count, 0),
  );
  const tiles: StatTile[] = [
    {
      label: "Accounts",
      value: number(total),
      change: {
        text: `+${number(thisWeek)}`,
        direction: thisWeek ? "up" : "flat",
        good: null,
        against: "in the last 7 days",
      },
      trend: cumulative,
    },
    {
      label: "Sign-ups",
      value: number(thisWeek),
      change: {
        text: `${thisWeek >= lastWeek ? "+" : "−"}${number(Math.abs(thisWeek - lastWeek))}`,
        direction:
          thisWeek === lastWeek ? "flat" : thisWeek > lastWeek ? "up" : "down",
        good: thisWeek === lastWeek ? null : thisWeek > lastWeek,
        against: "vs the week before",
      },
      trend: weeks.map((week) => week.count),
    },
    {
      label: "Storage",
      value: bytes(overview?.storageBytes ?? 0).split(" ")[0]!,
      unit: bytes(overview?.storageBytes ?? 0).split(" ")[1],
      note: "Encrypted data on this server",
    },
    {
      label: "Live connections",
      value:
        overview?.connections === null
          ? "—"
          : number(overview?.connections ?? 0),
      note:
        overview?.connections === null
          ? "Realtime runs on other nodes"
          : "On this node",
    },
    {
      label: "Queue depth",
      value: number(overview?.jobs.due ?? 0),
      note: overview?.jobs.overdue
        ? `${number(overview.jobs.overdue)} waiting over 2 min`
        : "Jobs ready to run",
    },
    {
      label: "Organisations",
      value: number(overview?.counts.organizations ?? 0),
      note: `${number(overview?.counts.devices ?? 0)} devices with keys`,
    },
  ];

  // What needs a person
  const attention: Attention[] = [];
  if (overview) {
    for (const cell of overview.health.filter(
      (c) => c.status === "down" || c.status === "degraded",
    ))
      attention.push({
        icon: cell.status === "down" ? "alert" : "warn",
        tone: cell.status === "down" ? "bad" : "warn",
        title:
          cell.service === "workers"
            ? "Jobs are waiting longer than usual"
            : `${SERVICE_NAMES[cell.service]} isn't healthy`,
        detail:
          cell.service === "workers"
            ? "Check that a node runs the worker role."
            : cell.measure,
        path: "/admin/system",
        label: "Open System",
      });
    if (overview.jobs.failed)
      attention.push({
        icon: "alert",
        tone: "bad",
        title: `${number(overview.jobs.failed)} ${overview.jobs.failed === 1 ? "job" : "jobs"} failed`,
        detail: "They used every attempt. Retry them from Jobs.",
        path: "/admin/jobs",
        label: "Open Jobs",
      });
    if (overview.failingDeliveries)
      attention.push({
        icon: "alert",
        tone: "bad",
        title: `${number(overview.failingDeliveries)} webhook ${overview.failingDeliveries === 1 ? "delivery" : "deliveries"} failed today`,
        detail: "Replay them once the receiver is back.",
        path: "/admin/integrations?tab=webhooks",
        label: "Open the delivery log",
      });
  }
  const visibleAttention = attention.filter((item) => {
    const id = item.path.split("?")[0]!.split("/")[2] as Parameters<
      typeof access.opens
    >[0];
    return access.opens(id);
  });

  // What's left to set up, after first-run setup and until it's done
  const missing = overview
    ? [
        !overview.setUp.email && {
          label: "Email",
          path: "/admin/settings#email",
        },
        !overview.setUp.transcription && {
          label: "Cloud transcription",
          path: "/admin/settings#transcription",
        },
        !overview.setUp.ai && {
          label: "AI models",
          path: "/admin/settings#ai",
        },
      ].filter((item): item is { label: string; path: string } => !!item)
    : [];

  const days = usage.data?.days ?? [];
  return (
    <div className="page">
      <PageHeader
        title="Overview"
        sub={
          <>
            {location.host} · Updated{" "}
            <span className="tnum">
              {new Date().toLocaleTimeString("en-GB", {
                hour: "2-digit",
                minute: "2-digit",
              })}
            </span>
          </>
        }
      />
      {missing.length > 0 &&
        access.opens("settings") &&
        (welcome || missing.length < 3) && (
          <div className="page-alert">
            <Alert
              tone="info"
              title={
                welcome
                  ? "Your server is ready. Here's what to set up next"
                  : "Some features aren't set up yet"
              }
            >
              {missing.map((item, index) => (
                <span key={item.label}>
                  {index > 0 && " · "}
                  <a href={item.path} onClick={followLink}>
                    {item.label}
                  </a>
                </span>
              ))}
            </Alert>
          </div>
        )}
      <div className="grid">
        {overview ? (
          <HealthRow
            cells={overview.health.map((cell) => ({
              name: SERVICE_NAMES[cell.service],
              status: cell.status,
              measure: cell.measure,
            }))}
            onOpen={
              access.opens("system")
                ? () => navigate("/admin/system")
                : undefined
            }
          />
        ) : null}
        <StatStrip tiles={tiles} loading={!overview} />
        <Panel title="Sign-ups" sub="per week" span={8}>
          {overview ? (
            <ColumnChart
              height={240}
              labels={weeks.map((week) => date(week.start))}
              series={[
                {
                  name: "Sign-ups",
                  color: 1,
                  values: weeks.map((week) => week.count),
                },
              ]}
              summary={`Sign-ups per week over the last 12 weeks: ${number(thisWeek)} in the last 7 days.`}
            />
          ) : (
            <div className="chart chart-h240 sk-plot" aria-hidden="true" />
          )}
        </Panel>
        <Panel
          title="Needs attention"
          span={4}
          flush
          end={
            visibleAttention.length ? (
              <Count value={visibleAttention.length} attention />
            ) : undefined
          }
        >
          {visibleAttention.length === 0 ? (
            <div className="panel-body">
              <p className="quiet-note">
                Nothing needs attention. Failed jobs and webhook failures show
                up here.
              </p>
            </div>
          ) : (
            <ul className="attn">
              {visibleAttention.map((item) => (
                <li key={item.title}>
                  <Icon name={item.icon} className={item.tone} />
                  <div>
                    <div className="t">{item.title}</div>
                    <div className="d">{item.detail}</div>
                  </div>
                  <a
                    className="iconbtn"
                    href={item.path}
                    aria-label={item.label}
                    title={item.label}
                    onClick={followLink}
                  >
                    <Icon name="chev-r" />
                  </a>
                </li>
              ))}
            </ul>
          )}
        </Panel>
        {access.can("usage:read") && (
          <Panel
            title="Cloud transcription"
            sub="hours per day, this month"
            span={6}
          >
            {usage.error ? (
              <State icon="alert" bad title="Couldn't load usage">
                {usage.error}
              </State>
            ) : (
              <ColumnChart
                labels={days.map((day) => date(day.day))}
                series={[
                  {
                    name: "Transcription",
                    color: 1,
                    values: days.map((day) => day.transcriptionSeconds / 3600),
                  },
                ]}
                format={(value) => hours(value * 3600)}
                summary={`Cloud transcription hours per day this month, ${hours(days.reduce((sum, day) => sum + day.transcriptionSeconds, 0))} in total.`}
              />
            )}
          </Panel>
        )}
        {access.can("audit:read") && (
          <Panel
            title="Recent admin activity"
            span={6}
            flush
            end={
              <a
                className="btn btn-quiet btn-sm"
                href="/admin/audit"
                onClick={followLink}
              >
                Audit log
                <Icon name="chev-r" />
              </a>
            }
          >
            {activity.data ? (
              <AuditList data={activity.data} compact />
            ) : activity.error ? (
              <State icon="alert" bad title="Couldn't load the audit log">
                {activity.error}
              </State>
            ) : null}
          </Panel>
        )}
      </div>
    </div>
  );
}
