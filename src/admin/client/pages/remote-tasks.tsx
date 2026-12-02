/**
 * Remote tasks on the Jobs page (plan §12, §13): how many tasks the server runs, how runs went
 * today, the task runner's key and each runner node's health, recent runs, and the switches for
 * turning remote tasks on or off and how many run at once. Metadata only: the server can't read
 * any task.
 */
import { useState, type ReactNode } from "react";
import { api } from "../api.ts";
import { ConfirmDialog } from "../identity.tsx";
import { ago, number, plural, timestamp } from "../format.ts";
import { useLoad } from "../hooks.ts";
import { useAdmin } from "../session.tsx";
import {
  Alert,
  Badge,
  Button,
  SelectField,
  State,
  Switch,
} from "../ui/controls.tsx";
import { KeyValues, Panel, StatStrip } from "../ui/layout.tsx";
import { Presence, useToast } from "../ui/overlays.tsx";
import { type Column, DataTable } from "../ui/table.tsx";
import { lockHint } from "./common.tsx";
import type { RemoteRun, RemoteTasksOverview, SettingView } from "./types.ts";

/** Runs at once per node to choose from. */
const CONCURRENCY = [1, 2, 3, 4, 6, 8, 12, 16];
/** Longest run, in minutes, to choose from. */
const MAX_MINUTES = [5, 10, 15, 30, 60];

/** What each run error code means, for admins. */
const CODES: Record<string, string> = {
  task_failed: "The task ran into a problem (its owner sees why)",
  timed_out: "Took longer than the limit",
  not_included: "Plan doesn't include remote tasks",
  plan_paused: "Paused: plan doesn't include server runs",
  runner_unavailable: "Runner didn't start or crashed",
  server_error: "The server hit an error running it",
  server_unreachable: "Runner couldn't reach the API",
  key_outdated: "Owner's key changed; waiting for a computer",
  runner_key_changed: "Sealed to an old runner key",
  task_off: "Owner turned it off",
  task_gone: "Owner deleted it",
  scope_changed: "Owner changed what it looks at",
  wrong_runner: "Key was for another runner",
  key_refused: "Key didn't open",
};

/** The remote tasks section. */
export function RemoteTasksSection() {
  const { access } = useAdmin();
  const toast = useToast();
  const overview = useLoad(
    () => api.get<RemoteTasksOverview>("/remote-tasks"),
    [],
  );
  const runs = useLoad(
    () => api.get<{ runs: RemoteRun[] }>("/remote-tasks/runs?limit=25"),
    [],
  );
  const settings = useLoad(
    () => api.get<{ settings: SettingView[] }>("/settings"),
    [],
  );
  const [dialog, setDialog] = useState<ReactNode>(null);
  const canChange = access.can("settings:write");
  const lockedBy = (key: string) =>
    settings.data?.settings.find((setting) => setting.key === key)?.lockedBy;

  // Settings change at once and say so
  const set = async (key: string, value: unknown, done: string) => {
    try {
      await api.put(`/settings/${key}`, { value });
      toast({
        title: done,
        detail: "It applies to every task-runner node within a few seconds.",
      });
      overview.reload();
      settings.reload();
    } catch (error) {
      toast({
        title: "Couldn't change the setting",
        detail: (error as Error).message,
        tone: "danger",
      });
    }
  };

  const rotate = () =>
    setDialog(
      <ConfirmDialog
        title="Give the task runner a new key?"
        body="Every remote task stops until its owner opens Cilica, checks the new key and allows it. Do this only if you think the runner's key was exposed."
        consequences={[
          `${plural(overview.data?.tasks.total ?? 0, "task")} stop until their owners allow the new key`,
        ]}
        typed="rotate"
        typedLabel="Type rotate to confirm"
        confirmLabel="Confirm and rotate"
        busyLabel="Rotating"
        onClose={() => setDialog(null)}
        onConfirm={async () => {
          await api.post("/remote-tasks/runner-key/rotate");
          toast({
            title: "The task runner has a new key.",
            detail:
              "Owners are asked to allow it the next time they open Cilica.",
          });
          overview.reload();
        }}
      />,
    );

  if (overview.error && !overview.data)
    return (
      <Panel title="Remote tasks" span={12}>
        <State
          icon="alert"
          bad
          title="Couldn't load remote tasks"
          actions={
            <Button size="sm" icon="retry" onClick={overview.reload}>
              Try again
            </Button>
          }
        >
          {overview.error}
        </State>
      </Panel>
    );

  const data = overview.data;
  const enabledLock = lockedBy("remoteTasks.enabled");
  const runColumns: Column<RemoteRun>[] = [
    {
      key: "account",
      header: "Account",
      priority: 1,
      render: (row) => row.email ?? <span className="mono">{row.userId}</span>,
    },
    {
      key: "status",
      header: "Outcome",
      priority: 1,
      render: (row) => {
        if (row.status === "succeeded")
          return (
            <Badge tone="success" icon="ok">
              Finished
            </Badge>
          );
        if (row.status === "failed")
          return (
            <Badge tone="danger" icon="alert">
              Failed
            </Badge>
          );
        if (row.status === "running")
          return (
            <Badge tone="info" icon="activity">
              Running
            </Badge>
          );
        return (
          <Badge tone="neutral" icon="clock">
            Waiting
          </Badge>
        );
      },
    },
    {
      key: "why",
      header: "Why",
      priority: 2,
      secondary: true,
      render: (row) =>
        row.errorCode ? (
          <span title={row.errorCode}>
            {CODES[row.errorCode] ?? row.errorCode}
          </span>
        ) : (
          "—"
        ),
    },
    {
      key: "due",
      header: "Due",
      priority: 3,
      secondary: true,
      render: (row) => (
        <span title={timestamp(row.scheduledFor)}>{ago(row.scheduledFor)}</span>
      ),
    },
    {
      key: "attempts",
      header: "Tries",
      priority: 3,
      numeric: true,
      render: (row) => number(row.attempts),
    },
    {
      key: "collected",
      header: "Collected",
      priority: 2,
      render: (row) =>
        row.delivered
          ? "Yes"
          : row.status === "succeeded" || row.status === "failed"
            ? "Not yet"
            : "—",
    },
  ];

  return (
    <>
      {data && data.enabled && !data.offered && (
        <div className="page-alert c12">
          <Alert
            tone="warning"
            title="Remote tasks are on, but nobody can use them yet"
          >
            The server offers them once a node with the tasks role has a working
            task runner and an AI model is set up under Providers. Check the
            nodes below.
          </Alert>
        </div>
      )}
      <StatStrip
        loading={overview.loading && !data}
        tiles={[
          {
            label: "Tasks on the server",
            value: number(data?.tasks.total ?? 0),
          },
          {
            label: "Waiting for their owner",
            value: number(data?.tasks.waitingForOwner ?? 0),
            note: "Need a new key from a computer",
          },
          {
            label: "Paused by plan",
            value: number(data?.tasks.pausedByPlan ?? 0),
            note: "Resume when the plan includes server runs again",
          },
          {
            label: "Finished today",
            value: number(data?.last24h.succeeded ?? 0),
          },
          { label: "Failed today", value: number(data?.last24h.failed ?? 0) },
        ]}
      />
      <Panel
        title="Remote tasks"
        sub="Scheduled tasks that run here while people's computers are off"
        span={6}
      >
        <div>
          <KeyValues
            items={[
              [
                "Run tasks on this server",
                <Switch
                  key="enabled"
                  label="Run tasks on this server"
                  checked={data?.enabled ?? false}
                  disabled={!canChange || !!enabledLock}
                  onChange={(on) =>
                    void set(
                      "remoteTasks.enabled",
                      on,
                      on
                        ? "Remote tasks are on."
                        : "Remote tasks are off. Tasks people moved here wait until you turn them on again.",
                    )
                  }
                />,
              ],
              [
                "Runs at once, per node",
                <SelectField
                  key="concurrency"
                  aria-label="Runs at once, per node"
                  value={String(data?.concurrency ?? 2)}
                  disabled={!canChange || !!lockedBy("remoteTasks.concurrency")}
                  options={CONCURRENCY.map((n) => ({
                    value: String(n),
                    label: String(n),
                  }))}
                  onChange={(event) =>
                    void set(
                      "remoteTasks.concurrency",
                      Number(event.target.value),
                      `Each node runs up to ${event.target.value} at once.`,
                    )
                  }
                />,
              ],
              [
                "Longest run",
                <SelectField
                  key="minutes"
                  aria-label="Longest run"
                  value={String(data?.maxRunMinutes ?? 10)}
                  disabled={!canChange}
                  options={MAX_MINUTES.map((n) => ({
                    value: String(n),
                    label: `${n} minutes`,
                  }))}
                  onChange={(event) =>
                    void set(
                      "remoteTasks.maxRunMinutes",
                      Number(event.target.value),
                      `Runs stop after ${event.target.value} minutes.`,
                    )
                  }
                />,
              ],
            ]}
          />
          {!canChange && (
            <p className="muted">
              {lockHint("settings:write", "change these")}
            </p>
          )}
          {enabledLock && (
            <p className="muted">
              Fixed by the {enabledLock} environment variable.
            </p>
          )}
        </div>
      </Panel>
      <Panel
        title="Task runner"
        sub={data?.runner ? `Key ${data.runner.keyId}` : "No key yet"}
        span={6}
        end={
          <Button
            size="sm"
            icon="key"
            disabled={!access.can("jobs:write") || !data?.runner}
            title={
              access.can("jobs:write")
                ? "Also available as POST /api/manage/v1/remote-tasks/runner-key/rotate"
                : lockHint("jobs:write", "rotate the runner key")
            }
            onClick={rotate}
          >
            New key
          </Button>
        }
        flush
      >
        <DataTable
          label="Task-runner nodes"
          density="compact"
          columns={[
            {
              key: "node",
              header: "Node",
              priority: 1,
              render: (row) => <span className="mono">{row.id}</span>,
            },
            {
              key: "health",
              header: "Runner",
              priority: 1,
              render: (row) =>
                row.healthy ? (
                  <Badge tone="success" icon="ok">
                    {row.version}
                  </Badge>
                ) : (
                  <Badge tone="danger" icon="alert">
                    {row.version ? "Not seen lately" : "Not working"}
                  </Badge>
                ),
            },
            {
              key: "running",
              header: "Running",
              priority: 2,
              numeric: true,
              render: (row) => number(row.running),
            },
            {
              key: "seen",
              header: "Last seen",
              priority: 2,
              secondary: true,
              render: (row) => (
                <span title={row.problem ?? timestamp(row.seenAt)}>
                  {row.problem ?? ago(row.seenAt)}
                </span>
              ),
            },
          ]}
          rows={data?.nodes ?? []}
          rowKey={(row) => row.id}
          rowLabel={(row) => row.id}
          loading={overview.loading && !data}
          empty={
            <State icon="server" title="No task-runner nodes">
              Run a node with the tasks role (CILICA_ROLES includes tasks or
              all) and set CILICA_TASK_RUNNER to the cilica-task-runner binary.
            </State>
          }
        />
      </Panel>
      <Panel
        title="Recent task runs"
        sub="Outcomes by metadata only; results are sealed for their owners"
        span={12}
        flush
      >
        <DataTable
          label="Recent task runs"
          density="compact"
          columns={runColumns}
          rows={runs.data?.runs ?? []}
          rowKey={(row) => row.id}
          rowLabel={(row) => `Run for ${row.email ?? row.userId}`}
          loading={runs.loading && !runs.data}
          empty={
            <State icon="clock" title="No task runs yet">
              Runs show up here once someone moves a scheduled task to the
              server.
            </State>
          }
        />
      </Panel>
      <Presence>{dialog}</Presence>
    </>
  );
}
