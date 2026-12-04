/**
 * Home: what needs a person, first. A masthead with the ridges, a one-line summary and a chip per
 * service; then the inbox, grouped by what kind of attention each item needs (broken, not set up
 * yet), beside the key figures and the latest admin activity. Sign-ups by
 * week close the page; deeper numbers live in Insights.
 */
import { api } from "../api.ts";
import { bytes, date, number, plural } from "../format.ts";
import { useLoad } from "../hooks.ts";
import { followLink } from "../../../web/client/router.ts";
import { useAdmin } from "../session.tsx";
import { ColumnChart } from "../ui/charts.tsx";
import { Count, State } from "../ui/controls.tsx";
import { Icon, type IconName } from "../ui/icons.tsx";
import {
  HEALTH,
  KeyValues,
  Panel,
  Ridges,
  SERVICE_NAMES,
} from "../ui/layout.tsx";
import { AuditList, type AuditPage as AuditData } from "./audit.tsx";
import type { Overview } from "./types.ts";

/** The inbox's groups, in the order they're shown. */
type Group = "broken" | "setup";

const GROUP_TITLES: Record<Group, string> = {
  broken: "Something isn't working",
  setup: "Finish setting up",
};

/** One thing that needs a person. */
interface Item {
  group: Group;
  icon: IconName;
  tone: "bad" | "warn" | "neu";
  title: string;
  detail: string;
  path: string;
  action: string;
}

/** A greeting for the time of day, in the admin's own time zone. */
function greeting(): string {
  const hour = new Date().getHours();
  return hour < 5
    ? "Good evening"
    : hour < 12
      ? "Good morning"
      : hour < 18
        ? "Good afternoon"
        : "Good evening";
}

/** What needs a person, from the overview's failures and what isn't set up. */
function inboxOf(overview: Overview): Item[] {
  const items: Item[] = [];
  for (const cell of overview.health.filter(
    (c) => c.status === "down" || c.status === "degraded",
  ))
    items.push({
      group: "broken",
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
      action: "Open System",
    });
  if (overview.jobs.failed)
    items.push({
      group: "broken",
      icon: "alert",
      tone: "bad",
      title: `${plural(overview.jobs.failed, "job")} failed`,
      detail: "They used every attempt. Retry them once the cause is fixed.",
      path: "/admin/activity#jobs",
      action: "Open jobs",
    });
  if (overview.failingDeliveries)
    items.push({
      group: "broken",
      icon: "alert",
      tone: "bad",
      title: `${plural(overview.failingDeliveries, "webhook delivery", "webhook deliveries")} failed today`,
      detail: "Replay them once the receiver is back.",
      path: "/admin/developers?tab=webhooks",
      action: "Open deliveries",
    });
  const setup: Array<[boolean, string, string, string]> = [
    [
      overview.setUp.email,
      "Connect email",
      "Invites, confirmations and password resets go nowhere until it's set up.",
      "/admin/settings#email",
    ],
    [
      overview.setUp.transcription,
      "Add a transcription provider",
      "People can't transcribe in the cloud until one is on.",
      "/admin/services#transcription",
    ],
    [
      overview.setUp.ai,
      "Add an AI provider",
      "The app's assistant needs a provider and a model.",
      "/admin/services#ai",
    ],
  ];
  for (const [done, title, detail, path] of setup)
    if (!done)
      items.push({
        group: "setup",
        icon: "plus",
        tone: "neu",
        title,
        detail,
        path,
        action: "Set up",
      });
  return items;
}

/** The home page. The shell loads the overview data once a minute and shares it. */
export function HomePage({
  overview,
  welcome,
}: {
  overview: Overview | null;
  welcome: boolean;
}) {
  const { access } = useAdmin();
  const activity = useLoad(
    () =>
      access.can("audit:read")
        ? api.get<AuditData>("/audit?limit=5")
        : Promise.resolve(null),
    [],
  );

  // Only what the role can open, grouped
  const pageOf = (path: string) => path.split(/[?#]/)[0]!.split("/")[2] ?? "";
  const items = overview
    ? inboxOf(overview).filter((item) =>
        access
          .pages()
          .some((page) => page.path === `/admin/${pageOf(item.path)}`),
      )
    : [];
  const groups = (["broken", "setup"] as const)
    .map((group) => ({
      group,
      items: items.filter((item) => item.group === group),
    }))
    .filter((entry) => entry.items.length);
  const waiting = items.filter((item) => item.group !== "setup").length;

  const weeks = overview?.signUps ?? [];
  const thisWeek = weeks[weeks.length - 1]?.count ?? 0;

  return (
    <div className="page home">
      <section className="home-mast" aria-labelledby="home-title">
        <Ridges />
        <div className="home-hello">
          <h1 id="home-title">
            {welcome ? "Your server is ready" : greeting()}
          </h1>
          <p>
            {!overview
              ? "Checking the server"
              : waiting === 0
                ? "Nothing needs you. Every service is answering."
                : `${waiting === 1 ? "One thing needs" : `${waiting} things need`} you.`}
          </p>
        </div>
        {overview && (
          <ul className="home-health" aria-label="Services">
            {overview.health.map((cell) => {
              const look = HEALTH[cell.status];
              return (
                <li key={cell.service}>
                  <a
                    className="hchip"
                    href="/admin/system"
                    onClick={followLink}
                    title={`${SERVICE_NAMES[cell.service]}: ${look.word}`}
                  >
                    <Icon
                      name={look.icon}
                      className={look.className}
                      label={look.word}
                    />
                    {SERVICE_NAMES[cell.service]}
                    <span className="m">{cell.measure}</span>
                  </a>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <div className="home-grid">
        <div className="inbox">
          {overview && groups.length === 0 && (
            <div className="inbox-zero">
              <Icon name="ok" className="ok" />
              <h2>Nothing needs you</h2>
              <p>
                Failures and setup gaps show up here the moment they happen.
              </p>
            </div>
          )}
          {groups.map(({ group, items: list }) => (
            <section
              key={group}
              className="inbox-group"
              aria-label={GROUP_TITLES[group]}
            >
              <h2>
                {GROUP_TITLES[group]}
                <Count value={list.length} attention={group === "broken"} />
              </h2>
              <ul>
                {list.map((item) => (
                  <li key={item.title} className={`inbox-item t-${item.tone}`}>
                    <Icon name={item.icon} className={item.tone} />
                    <div>
                      <div className="t">{item.title}</div>
                      <div className="d">{item.detail}</div>
                    </div>
                    <a
                      className="btn btn-secondary btn-sm"
                      href={item.path}
                      onClick={followLink}
                    >
                      {item.action}
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>

        <aside className="home-aside">
          <Panel title="At a glance">
            <KeyValues
              items={[
                [
                  "People",
                  <span className="num">
                    {number(overview?.counts.accounts ?? 0)}
                  </span>,
                ],
                [
                  "Joined this week",
                  <span className="num">{number(thisWeek)}</span>,
                ],
                [
                  "Organisations",
                  <span className="num">
                    {number(overview?.counts.organizations ?? 0)}
                  </span>,
                ],
                [
                  "Devices with keys",
                  <span className="num">
                    {number(overview?.counts.devices ?? 0)}
                  </span>,
                ],
                [
                  "Storage",
                  <span className="num">
                    {bytes(overview?.storageBytes ?? 0)}
                  </span>,
                ],
                [
                  "Live connections",
                  overview?.connections === null ? (
                    "On other nodes"
                  ) : (
                    <span className="num">
                      {number(overview?.connections ?? 0)}
                    </span>
                  ),
                ],
              ]}
            />
          </Panel>
          {access.can("audit:read") && (
            <Panel
              title="Recent admin activity"
              flush
              end={
                <a
                  className="btn btn-quiet btn-sm"
                  href="/admin/activity"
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
        </aside>
      </div>

      <Panel title="Sign-ups" sub="per week">
        {overview ? (
          <ColumnChart
            height={200}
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
    </div>
  );
}
