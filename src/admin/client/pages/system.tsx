/**
 * System: versions, migrations, this node, where the dashboard is served, what the server can and
 * can't see, and the licence notice.
 */
import { api } from "../api.ts";
import { number } from "../format.ts";
import { useLoad } from "../hooks.ts";
import { Alert, Badge, Button, State } from "../ui/controls.tsx";
import {
  Code,
  HealthRow,
  KeyValues,
  PageHeader,
  Panel,
} from "../ui/layout.tsx";
import type { Overview, SystemInfo } from "./types.ts";

/** The free licence's limit: up to 10 people in one organisation. */
const FREE_PEOPLE = 10;

/** Names for the health row's services. */
const SERVICES: Record<Overview["health"][number]["service"], string> = {
  api: "API",
  realtime: "Realtime",
  workers: "Workers",
  database: "Database",
  storage: "Storage",
  transcription: "Transcription",
  ai: "AI gateway",
};

/** The system page. */
export function SystemPage() {
  const system = useLoad(() => api.get<SystemInfo>("/system"), []);
  const overview = useLoad(() => api.get<Overview>("/overview"), []);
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
  const uptime = data ? Math.round(data.node.uptimeSeconds / 3600) : 0;
  const pending = data
    ? data.database.migrationsKnown - data.database.migrationsApplied
    : 0;
  return (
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
      <div className="grid">
        {overview.data && (
          <HealthRow
            cells={overview.data.health.map((cell) => ({
              name: SERVICES[cell.service],
              status: cell.status,
              measure: cell.measure,
            }))}
          />
        )}
        {data && (
          <>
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
                  [
                    "Public URL",
                    <span className="mono">{data.publicUrl}</span>,
                  ],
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
                    "Back up Postgres and the storage with your usual tools; the server keeps nothing anywhere else.",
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
                  The free licence covers up to {FREE_PEOPLE} in one
                  organisation. Get a licence at cilica.si/server.
                </Alert>
              ) : (
                <p className="quiet-note">
                  {number(data.people)} of {FREE_PEOPLE} people. The free
                  licence covers up to {FREE_PEOPLE} people in one organisation;
                  larger organisations get a licence at cilica.si/server.
                </p>
              )}
            </Panel>
            <div className="c12">
              <Alert tone="sealed" title="What this server can see">
                This server can see accounts, emails, device names, sizes,
                timestamps and who shares with whom. It can't see note titles,
                notes, transcripts, attachments, people, voiceprints or
                settings.
              </Alert>
            </div>
            <div className="c12">
              <p className="quiet-note">
                The dashboard can be turned off with{" "}
                <Code>CILICA_ADMIN_ENABLED=false</Code>, or moved to its own
                port with <Code>CILICA_ADMIN_PORT</Code> so it stays off the
                public internet.
              </p>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
