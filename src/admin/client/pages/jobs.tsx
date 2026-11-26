/**
 * Jobs: each background queue's depth, failed jobs with retry, the recurring schedules, and
 * remote scheduled tasks with the task runner's health.
 */
import { api } from "../api.ts";
import { ago, number, plural, timestamp } from "../format.ts";
import { useLoad } from "../hooks.ts";
import { useAdmin } from "../session.tsx";
import { Alert, Badge, Button, State } from "../ui/controls.tsx";
import { PageHeader, Panel } from "../ui/layout.tsx";
import { useToast } from "../ui/overlays.tsx";
import { type Column, DataTable } from "../ui/table.tsx";
import { lockHint } from "./common.tsx";
import { RemoteTasksSection } from "./remote-tasks.tsx";
import type { FailedJob, Queues } from "./types.ts";

/** The jobs page. */
export function JobsPage() {
  const { access } = useAdmin();
  const toast = useToast();
  const queues = useLoad(() => api.get<Queues>("/jobs/queues"), []);
  const failed = useLoad(
    () => api.get<{ jobs: FailedJob[] }>("/jobs/failed"),
    [],
  );

  const retry = async (job: FailedJob) => {
    try {
      await api.post(`/jobs/failed/${job.id}/retry`);
      toast({ title: `Put the ${job.queue} job back on its queue.` });
      failed.reload();
      queues.reload();
    } catch (error) {
      toast({
        title: "Couldn't retry the job",
        detail: (error as Error).message,
        tone: "danger",
      });
    }
  };

  const queueColumns: Column<Queues["queues"][number]>[] = [
    {
      key: "queue",
      header: "Queue",
      priority: 1,
      render: (row) => <span className="mono">{row.queue}</span>,
    },
    {
      key: "due",
      header: "Ready",
      priority: 1,
      numeric: true,
      render: (row) => number(row.due),
    },
    {
      key: "running",
      header: "Running",
      priority: 2,
      numeric: true,
      render: (row) => number(row.running),
    },
    {
      key: "scheduled",
      header: "Scheduled",
      priority: 3,
      numeric: true,
      render: (row) => number(row.scheduled),
    },
    {
      key: "failed",
      header: "Failed",
      priority: 1,
      numeric: true,
      render: (row) =>
        row.failed ? (
          <Badge tone="danger" icon="alert">
            {number(row.failed)}
          </Badge>
        ) : (
          "0"
        ),
    },
    {
      key: "oldest",
      header: "Oldest ready",
      priority: 2,
      secondary: true,
      render: (row) =>
        row.oldestDueAt ? (
          <span title={timestamp(row.oldestDueAt)}>{ago(row.oldestDueAt)}</span>
        ) : (
          "—"
        ),
    },
  ];
  const failedColumns: Column<FailedJob>[] = [
    {
      key: "queue",
      header: "Queue",
      priority: 1,
      render: (row) => <span className="mono">{row.queue}</span>,
    },
    {
      key: "status",
      header: "Status",
      priority: 1,
      render: () => (
        <Badge tone="danger" icon="alert">
          Failed
        </Badge>
      ),
    },
    {
      key: "error",
      header: "Last error",
      priority: 2,
      secondary: true,
      render: (row) => (
        <span title={row.lastError ?? undefined}>{row.lastError ?? "—"}</span>
      ),
    },
    {
      key: "attempts",
      header: "Attempts",
      priority: 3,
      numeric: true,
      render: (row) => number(row.attempts),
    },
    {
      key: "failed",
      header: "Failed",
      priority: 1,
      secondary: true,
      sorted: "descending",
      render: (row) => (
        <span title={timestamp(row.failedAt)}>{ago(row.failedAt)}</span>
      ),
    },
  ];

  const overdue = queues.data?.queues.some(
    (queue) =>
      queue.oldestDueAt &&
      Date.now() - new Date(queue.oldestDueAt).getTime() > 2 * 60_000,
  );
  return (
    <div className="page">
      <PageHeader
        title="Jobs"
        sub="Background work: email, webhook deliveries, account deletion, housekeeping and remote tasks."
        actions={
          <Button
            icon="retry"
            onClick={() => {
              queues.reload();
              failed.reload();
            }}
          >
            Refresh
          </Button>
        }
      />
      {overdue && (
        <div className="page-alert">
          <Alert tone="warning" title="Jobs are waiting longer than usual">
            Some ready jobs have waited over 2 minutes. Check that a node runs
            the worker role (CILICA_ROLES includes worker or all).
          </Alert>
        </div>
      )}
      <div className="grid">
        <Panel title="Queues" span={12} flush>
          {queues.error && !queues.data ? (
            <State
              icon="alert"
              bad
              title="Couldn't load the queues"
              actions={
                <Button size="sm" icon="retry" onClick={queues.reload}>
                  Try again
                </Button>
              }
            >
              {queues.error}
            </State>
          ) : (
            <DataTable
              label="Queues"
              density="compact"
              columns={queueColumns}
              rows={queues.data?.queues ?? []}
              rowKey={(row) => row.queue}
              rowLabel={(row) => row.queue}
              loading={queues.loading}
              empty={
                <State icon="jobs" title="Every queue is empty">
                  Nothing is waiting to run.
                </State>
              }
            />
          )}
        </Panel>
        <Panel
          title="Failed jobs"
          sub={failed.data ? plural(failed.data.jobs.length, "job") : undefined}
          span={12}
          flush
        >
          {failed.error && !failed.data ? (
            <State
              icon="alert"
              bad
              title="Couldn't load failed jobs"
              actions={
                <Button size="sm" icon="retry" onClick={failed.reload}>
                  Try again
                </Button>
              }
            >
              {failed.error}
            </State>
          ) : (
            <DataTable
              label="Failed jobs"
              density="compact"
              columns={failedColumns}
              rows={failed.data?.jobs ?? []}
              rowKey={(row) => row.id}
              rowLabel={(row) => `${row.queue} job`}
              loading={failed.loading}
              actions={(row) => (
                <Button
                  size="sm"
                  icon="retry"
                  disabled={!access.can("jobs:write")}
                  title={
                    access.can("jobs:write")
                      ? "Also available as POST /api/manage/v1/jobs/failed/{id}/retry"
                      : lockHint("jobs:write", "retry jobs")
                  }
                  onClick={() => void retry(row)}
                >
                  Retry
                </Button>
              )}
              empty={
                <State icon="ok" title="No failed jobs">
                  Jobs that use every attempt show up here, so you can retry
                  them.
                </State>
              }
            />
          )}
        </Panel>
        <Panel title="Schedules" span={12} flush>
          <DataTable
            label="Schedules"
            density="compact"
            columns={[
              {
                key: "name",
                header: "Schedule",
                priority: 1,
                render: (row) => <span className="mono">{row.name}</span>,
              },
              {
                key: "cron",
                header: "When",
                priority: 2,
                render: (row) => <span className="mono">{row.cron}</span>,
              },
              {
                key: "queue",
                header: "Queue",
                priority: 3,
                render: (row) => <span className="mono">{row.queue}</span>,
              },
              {
                key: "next",
                header: "Next run",
                priority: 1,
                secondary: true,
                render: (row) => (
                  <span title={timestamp(row.nextRunAt)}>
                    {timestamp(row.nextRunAt)}
                  </span>
                ),
              },
            ]}
            rows={queues.data?.schedules ?? []}
            rowKey={(row) => row.name}
            rowLabel={(row) => row.name}
            loading={queues.loading}
            empty={
              <State icon="clock" title="No schedules yet">
                Schedules appear once a worker has started.
              </State>
            }
          />
        </Panel>
        <RemoteTasksSection />
      </div>
    </div>
  );
}
