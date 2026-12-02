/**
 * System: the deployment drawn as a live canvas (the public address, this node, the shared state
 * and every service it talks to, each with its health), where choosing a part opens its card; and
 * the details: versions, migrations, this node, where the dashboard is served, what the server can
 * and can't see, and the licence notice.
 */
import { useState } from "react";
import { api } from "../api.ts";
import { number } from "../format.ts";
import { useLoad } from "../hooks.ts";
import { followLink } from "../../../web/client/router.ts";
import { useAdmin } from "../session.tsx";
import { Alert, Badge, Button, State, Tabs } from "../ui/controls.tsx";
import { Icon, type IconName } from "../ui/icons.tsx";
import {
  Code,
  DrawerSection,
  HEALTH,
  KeyValues,
  PageHeader,
  Panel,
} from "../ui/layout.tsx";
import { Drawer, Presence } from "../ui/overlays.tsx";
import type { Overview, SystemInfo } from "./types.ts";

/** The free licence's limit: up to 10 people in one organisation. */
const FREE_PEOPLE = 10;

type Health = Overview["health"][number]["status"];

/** One part of the deployment on the canvas, and what its card says. */
interface Part {
  id: string;
  name: string;
  icon: IconName;
  status: Health;
  /** One key measure, in mono on the canvas. */
  measure: string;
  facts: Array<[string, string]>;
  /** Where the part is set up, when it is set up somewhere in the dashboard. */
  settings?: { label: string; path: string };
}

/** The canvas's lanes, top to bottom, and the parts in each. */
interface Lane {
  name: string;
  parts: Part[];
  /** A dashed placeholder at the end of the lane, saying what isn't shown. */
  more?: string;
}

/** The deployment as lanes of parts, from what `/system` and `/overview` report. */
function lanes(system: SystemInfo, overview: Overview | null): Lane[] {
  const health = (service: Overview["health"][number]["service"]) =>
    overview?.health.find((cell) => cell.service === service);
  const cell = (
    service: Overview["health"][number]["service"],
  ): { status: Health; measure: string } => {
    const found = health(service);
    return found
      ? { status: found.status, measure: found.measure }
      : { status: "not_set_up", measure: "No reading yet" };
  };
  const host = new URL(system.publicUrl).host;
  const dashboardHost = new URL(system.dashboard.origin).host;
  const uptime = Math.round(system.node.uptimeSeconds / 3600);
  const running =
    uptime < 1
      ? "Under an hour"
      : uptime < 48
        ? `${uptime} h`
        : `${Math.round(uptime / 24)} days`;
  const pending =
    system.database.migrationsKnown - system.database.migrationsApplied;

  const edge: Part[] = [
    {
      id: "public",
      name: host,
      icon: "globe",
      status: cell("api").status,
      measure: "public address",
      facts: [
        ["Address", system.publicUrl],
        ["Answers", "The app, sync, sharing and the account pages"],
      ],
    },
  ];
  if (dashboardHost !== host)
    edge.push({
      id: "dashboard",
      name: dashboardHost,
      icon: "shield",
      status: "healthy",
      measure: "dashboard",
      facts: [
        ["Address", `${system.dashboard.origin}/admin`],
        ["Port", String(system.dashboard.port)],
      ],
    });

  const nodes: Lane = {
    name: "Nodes",
    parts: [
      {
        id: "node",
        name: "This node",
        icon: "server",
        status: "healthy",
        measure: system.node.roles.join(" · "),
        facts: [
          ["Version", system.version],
          ["Roles", system.node.roles.join(", ")],
          ["Running for", running],
          ["Runtime", system.runtime],
          ["Read replica", system.node.replica ? "Yes" : "No"],
        ],
      },
    ],
    more: system.node.clustered
      ? "Other nodes share state through Valkey. They aren't listed here yet."
      : undefined,
  };

  const shared: Part[] = [
    {
      id: "database",
      name: "Postgres",
      icon: "layers",
      status: system.database.ok ? cell("database").status : "down",
      measure: `${system.database.latencyMs} ms`,
      facts: [
        ["State", system.database.ok ? "Answering" : "Not answering"],
        ["Round trip", `${system.database.latencyMs} ms`],
        [
          "Migrations",
          pending > 0
            ? `${pending} not applied`
            : `All ${system.database.migrationsApplied} applied`,
        ],
        ["Read replica", system.node.replica ? "In use" : "None"],
      ],
    },
    {
      id: "storage",
      name: system.storage === "s3" ? "Object storage" : "Disk storage",
      icon: "download",
      ...cell("storage"),
      facts: [
        [
          "Where",
          system.storage === "s3"
            ? "An S3-compatible bucket"
            : "This node's disk",
        ],
        ["Holds", "Encrypted notes and attachments, never readable here"],
      ],
    },
    {
      id: "state",
      name: system.node.clustered ? "Valkey" : "Shared state",
      icon: "activity",
      status: "healthy",
      measure: system.node.clustered ? "across nodes" : "in Postgres",
      facts: [
        [
          "Kept in",
          system.node.clustered
            ? "Valkey, shared by every node"
            : "Postgres, on this single node",
        ],
        ["Holds", "Sign-in limits, realtime presence and job leases"],
      ],
    },
  ];

  const failing = overview?.failingDeliveries ?? 0;
  const jobs = overview?.jobs;
  const services: Part[] = [
    {
      id: "realtime",
      name: "Realtime",
      icon: "activity",
      ...cell("realtime"),
      facts: [
        [
          "Live connections",
          overview?.connections === null || overview?.connections === undefined
            ? "Not counted on this node"
            : number(overview.connections),
        ],
      ],
    },
    {
      id: "workers",
      name: "Workers",
      icon: "jobs",
      ...cell("workers"),
      facts: jobs
        ? [
            ["Due now", number(jobs.due)],
            ["Waiting too long", number(jobs.overdue)],
            ["Failed", number(jobs.failed)],
          ]
        : [],
      settings: { label: "Open jobs", path: "/admin/activity#jobs" },
    },
    {
      id: "ai",
      name: "AI gateway",
      icon: "bot",
      ...cell("ai"),
      facts: [["Requests and replies", "Passed through, never stored"]],
      settings: { label: "Open in Services", path: "/admin/services#ai" },
    },
    {
      id: "transcription",
      name: "Transcription",
      icon: "mic",
      ...cell("transcription"),
      facts: [["Audio", "Passed through memory to the provider, never stored"]],
      settings: {
        label: "Open in Services",
        path: "/admin/services#transcription",
      },
    },
    {
      id: "email",
      name: "Email",
      icon: "mail",
      status: overview?.setUp.email ? "healthy" : "not_set_up",
      measure: overview?.setUp.email ? "sending" : "not set up",
      facts: [["Sends", "Sign-in links, confirmations and password resets"]],
      settings: { label: "Open email settings", path: "/admin/settings#email" },
    },
    {
      id: "webhooks",
      name: "Webhooks",
      icon: "send",
      status: failing ? "degraded" : "healthy",
      measure: failing ? `${failing} failed today` : "delivering",
      facts: [["Failed deliveries today", number(failing)]],
      settings: {
        label: "Open webhooks",
        path: "/admin/developers?tab=webhooks",
      },
    },
  ];

  return [
    { name: "Public", parts: edge },
    nodes,
    { name: "Shared state", parts: shared },
    { name: "Services", parts: services },
  ];
}

/** The system page. */
export function SystemPage() {
  const system = useLoad(() => api.get<SystemInfo>("/system"), []);
  const overview = useLoad(() => api.get<Overview>("/overview"), []);
  const [tab, setTab] = useState<"canvas" | "details">("canvas");
  const [open, setOpen] = useState<string | null>(null);
  const data = system.data;
  if (system.error && !data)
    return (
      <div className="page">
        <PageHeader title="System" />
        <State
          icon="alert"
          bad
          title="Couldn't load the system's details"
          actions={
            <Button size="sm" icon="retry" onClick={system.reload}>
              Try again
            </Button>
          }
        >
          {system.error}
        </State>
      </div>
    );
  const drawn = data ? lanes(data, overview.data) : [];
  const part = drawn.flatMap((lane) => lane.parts).find((p) => p.id === open);
  return (
    <div className="workspace">
      <div className="page">
        <PageHeader
          title="System"
          sub={
            data
              ? `Cilica Server ${data.version} · protocol ${data.protocol.current}`
              : "Loading"
          }
          actions={
            <Button
              icon="retry"
              onClick={() => {
                system.reload();
                overview.reload();
              }}
            >
              Refresh
            </Button>
          }
        />
        <Tabs<"canvas" | "details">
          label="System"
          idBase="system"
          value={tab}
          onChange={setTab}
          tabs={[
            { value: "canvas" as const, label: "Canvas" },
            { value: "details" as const, label: "Details" },
          ]}
        />
        <div
          className="tab-panel"
          role="tabpanel"
          id="system-panel"
          aria-labelledby={`system-tab-${tab}`}
        >
          {tab === "canvas" ? (
            data ? (
              <SystemCanvas lanes={drawn} open={open} onOpen={setOpen} />
            ) : (
              <div className="topo topo-loading" aria-busy="true" />
            )
          ) : (
            data && <SystemDetails data={data} />
          )}
        </div>
      </div>
      <Presence>
        {part && <PartCard part={part} onClose={() => setOpen(null)} />}
      </Presence>
    </div>
  );
}

/**
 * The deployment as a canvas: lanes from the public address down to the services, joined by a
 * trunk that carries live traffic, each part showing its health and one measure. Choosing a part
 * opens its card.
 */
function SystemCanvas({
  lanes,
  open,
  onOpen,
}: {
  lanes: Lane[];
  open: string | null;
  onOpen(id: string): void;
}) {
  return (
    <div className="topo" role="group" aria-label="How this server is deployed">
      {lanes.map((lane) => (
        <section key={lane.name} className="topo-lane" aria-label={lane.name}>
          <h3 className="topo-name">{lane.name}</h3>
          <div className="topo-parts">
            {lane.parts.map((part) => {
              const look = HEALTH[part.status];
              return (
                <button
                  key={part.id}
                  type="button"
                  className={`topo-part s-${part.status}`}
                  aria-pressed={open === part.id}
                  onClick={() => onOpen(part.id)}
                >
                  <span className="topo-head">
                    <Icon name={part.icon} />
                    <b>{part.name}</b>
                    <Icon
                      name={look.icon}
                      className={look.className}
                      label={look.word}
                    />
                  </span>
                  <span className="topo-measure">{part.measure}</span>
                </button>
              );
            })}
            {lane.more && <p className="topo-more">{lane.more}</p>}
          </div>
        </section>
      ))}
    </div>
  );
}

/** A part's card: its health, what it does, the facts the server reports, and where to set it up. */
function PartCard({ part, onClose }: { part: Part; onClose(): void }) {
  const { access } = useAdmin();
  const look = HEALTH[part.status];
  const tone =
    part.status === "healthy"
      ? "success"
      : part.status === "degraded"
        ? "warning"
        : part.status === "down"
          ? "danger"
          : "neutral";
  const page = part.settings?.path.split(/[?#]/)[0]!.split("/")[2];
  const reachable =
    !part.settings ||
    !page ||
    access.pages().some((candidate) => candidate.path === `/admin/${page}`);
  return (
    <Drawer
      label={part.name}
      type="Service"
      onClose={onClose}
      head={
        <>
          <div className="drawer-id">
            <span className="avatar avatar-lg avatar-svc" aria-hidden="true">
              <Icon name={part.icon} />
            </span>
            <h2>{part.name}</h2>
            <div className="sub">
              <span className="mono">{part.measure}</span>
            </div>
          </div>
          <div className="drawer-badges">
            <Badge tone={tone} icon={look.icon}>
              {look.word}
            </Badge>
          </div>
          {part.settings && reachable && (
            <div className="drawer-actions">
              <a
                className="btn btn-secondary btn-sm"
                href={part.settings.path}
                onClick={followLink}
              >
                {part.settings.label}
              </a>
            </div>
          )}
        </>
      }
    >
      <DrawerSection title="What the server reports">
        <KeyValues items={part.facts} />
      </DrawerSection>
      <p className="quiet-note">
        The server reports metadata only. Notes, transcripts and prompts never
        pass through here in a readable form.
      </p>
    </Drawer>
  );
}

/** The details tab: versions, the node, the database, the licence and what the server can see. */
function SystemDetails({ data }: { data: SystemInfo }) {
  const uptime = Math.round(data.node.uptimeSeconds / 3600);
  const pending =
    data.database.migrationsKnown - data.database.migrationsApplied;
  return (
    <div className="grid">
      <Panel title="This server" span={6}>
        <KeyValues
          items={[
            ["Version", <span className="mono">{data.version}</span>],
            [
              "Client protocol",
              <span className="mono">
                {data.protocol.oldest === data.protocol.current
                  ? data.protocol.current
                  : `${data.protocol.oldest}–${data.protocol.current}`}
              </span>,
            ],
            ["Runtime", <span className="mono">{data.runtime}</span>],
            ["Public URL", <span className="mono">{data.publicUrl}</span>],
            [
              "Dashboard",
              <span className="mono">{data.dashboard.origin}/admin</span>,
            ],
            [
              "Storage",
              data.storage === "s3" ? "S3-compatible bucket" : "Disk",
            ],
          ]}
        />
      </Panel>
      <Panel title="This node" span={6}>
        <KeyValues
          items={[
            [
              "Roles",
              <span className="mono">{data.node.roles.join(", ")}</span>,
            ],
            [
              "Nodes",
              data.node.clustered
                ? "Several, sharing state through Valkey"
                : "One",
            ],
            ["Read replica", data.node.replica ? "Yes" : "No"],
            [
              "Running for",
              uptime < 1
                ? "Under an hour"
                : uptime < 48
                  ? `${uptime} h`
                  : `${Math.round(uptime / 24)} days`,
            ],
          ]}
        />
      </Panel>
      <Panel title="Database" span={6}>
        <KeyValues
          items={[
            [
              "State",
              data.database.ok ? (
                <Badge tone="success" icon="ok">
                  Answering
                </Badge>
              ) : (
                <Badge tone="danger" icon="down">
                  Not answering
                </Badge>
              ),
            ],
            [
              "Round trip",
              <span className="mono">{data.database.latencyMs} ms</span>,
            ],
            [
              "Migrations",
              pending > 0 ? (
                <Badge tone="warning" icon="warn">
                  {pending} not applied
                </Badge>
              ) : (
                `All ${data.database.migrationsApplied} applied`
              ),
            ],
            [
              "Backups",
              "Back up Postgres and the storage with your usual tools, and keep a copy of the master key (CILICA_MASTER_KEY) somewhere safe: without it, restored email and provider settings and two-factor sign-ins can't be read.",
            ],
          ]}
        />
      </Panel>
      <Panel title="Licence" span={6}>
        {data.people > FREE_PEOPLE ? (
          <Alert
            tone="warning"
            title={`${number(data.people)} people use this server`}
          >
            The free licence covers up to {FREE_PEOPLE} in one organisation. Get
            a licence at cilica.si/server.
          </Alert>
        ) : (
          <p className="quiet-note">
            {number(data.people)} of {FREE_PEOPLE} people. The free licence
            covers up to {FREE_PEOPLE} people in one organisation; larger
            organisations get a licence at cilica.si/server.
          </p>
        )}
      </Panel>
      <div className="c12">
        <Alert tone="sealed" title="What this server can see">
          This server can see accounts, emails, device names, sizes, timestamps
          and who shares with whom. It can't see note titles, notes,
          transcripts, attachments, people, voiceprints or settings.
        </Alert>
      </div>
      <div className="c12">
        <p className="quiet-note">
          The dashboard can be turned off with{" "}
          <Code>CILICA_ADMIN_ENABLED=false</Code>, or moved to its own port with{" "}
          <Code>CILICA_ADMIN_PORT</Code> so it stays off the public internet.
        </p>
      </div>
    </div>
  );
}
