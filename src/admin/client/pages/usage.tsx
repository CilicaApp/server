/**
 * Usage: AI credits and cloud transcription across the server, by day and by account, for one
 * calendar month (UTC), with export.
 */
import { api, withQuery } from "../api.ts";
import { date, hours, number } from "../format.ts";
import { useLoad } from "../hooks.ts";
import { followLink, navigate } from "../../../web/client/router.ts";
import { ColumnChart } from "../ui/charts.tsx";
import { Button, SelectField, State } from "../ui/controls.tsx";
import { PageHeader, Panel } from "../ui/layout.tsx";
import { type Column, DataTable } from "../ui/table.tsx";
import type { UsageSummary } from "./types.ts";

/** The last twelve months, newest first, as `YYYY-MM`. */
function recentMonths(): Array<{ value: string; label: string }> {
  const now = new Date();
  return Array.from({ length: 12 }, (_, index) => {
    const month = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - index, 1),
    );
    return {
      value: month.toISOString().slice(0, 7),
      label: month.toLocaleDateString("en-GB", {
        month: "long",
        year: "numeric",
        timeZone: "UTC",
      }),
    };
  });
}

/** The usage page. The month is in the URL. */
export function UsagePage({ params }: { params: URLSearchParams }) {
  const months = recentMonths();
  const period = params.get("period") ?? months[0]!.value;
  const usage = useLoad(
    () => api.get<UsageSummary>(withQuery("/usage", { period })),
    [period],
  );
  const days = usage.data?.days ?? [];
  const accounts = usage.data?.accounts ?? [];
  const totalCredits = days.reduce((sum, day) => sum + day.aiCredits, 0);
  const totalSeconds = days.reduce(
    (sum, day) => sum + day.transcriptionSeconds,
    0,
  );

  // CSV of the accounts that used most, for spreadsheets and billing checks
  const exportCsv = () => {
    const lines = [
      "account_id,email,ai_credits,transcription_seconds",
      ...accounts.map((row) =>
        [
          row.accountId,
          row.email,
          row.aiCredits,
          row.transcriptionSeconds,
        ].join(","),
      ),
    ];
    const link = document.createElement("a");
    link.href = URL.createObjectURL(
      new Blob([`${lines.join("\n")}\n`], { type: "text/csv" }),
    );
    link.download = `cilica-usage-${period}.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
  };

  const columns: Column<UsageSummary["accounts"][number]>[] = [
    {
      key: "account",
      header: "Account",
      priority: 1,
      render: (row) => (
        <a href={`/admin/accounts/${row.accountId}`} onClick={followLink}>
          {row.email}
        </a>
      ),
    },
    {
      key: "ai",
      header: "AI credits",
      priority: 1,
      numeric: true,
      render: (row) => number(row.aiCredits),
    },
    {
      key: "tr",
      header: "Transcription",
      priority: 1,
      numeric: true,
      render: (row) => hours(row.transcriptionSeconds),
    },
  ];

  return (
    <div className="page">
      <PageHeader
        title="Usage"
        sub={`${number(totalCredits)} AI credits and ${hours(totalSeconds)} of cloud transcription. Months are UTC.`}
        actions={
          <>
            <SelectField
              aria-label="Month"
              value={period}
              options={months}
              onChange={(event) =>
                navigate(
                  withQuery("/admin/insights", { period: event.target.value }),
                  { replace: true },
                )
              }
            />
            <Button
              icon="download"
              disabled={!accounts.length}
              onClick={exportCsv}
            >
              Export CSV
            </Button>
          </>
        }
      />
      {usage.error && !usage.data ? (
        <State
          icon="alert"
          bad
          title="Couldn't load usage"
          actions={
            <Button size="sm" icon="retry" onClick={usage.reload}>
              Try again
            </Button>
          }
        >
          {usage.error}
        </State>
      ) : (
        <div className="grid">
          <Panel title="AI credits" sub="per day" span={6}>
            <ColumnChart
              labels={days.map((day) => date(day.day))}
              series={[
                {
                  name: "AI credits",
                  color: 2,
                  values: days.map((day) => day.aiCredits),
                },
              ]}
              summary={`AI credits per day, ${number(totalCredits)} in total.`}
            />
          </Panel>
          <Panel title="Cloud transcription" sub="hours per day" span={6}>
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
              summary={`Cloud transcription hours per day, ${hours(totalSeconds)} in total.`}
            />
          </Panel>
          <Panel title="Accounts that used most" sub="top 50" span={12} flush>
            <DataTable
              label="Accounts that used most"
              columns={columns}
              rows={accounts}
              rowKey={(row) => row.accountId}
              rowLabel={(row) => row.email}
              onOpen={(row) => navigate(`/admin/accounts/${row.accountId}`)}
              loading={usage.loading}
              density="compact"
              empty={
                <State icon="chart" title="No usage yet this period">
                  AI requests and cloud transcription show up here as people use
                  them.
                </State>
              }
            />
          </Panel>
        </div>
      )}
    </div>
  );
}
