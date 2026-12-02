/**
 * Activity: who changed what (the audit log) and the background work the server is doing (jobs),
 * as two tabs. `#jobs` in the address opens the jobs tab, so links can point straight at it.
 */
import { useEffect, useState } from "react";
import { useAdmin } from "../session.tsx";
import { Tabs } from "../ui/controls.tsx";
import { PageHeader } from "../ui/layout.tsx";
import { AuditLog } from "./audit.tsx";
import { JobsView } from "./jobs.tsx";
import type { Overview } from "./types.ts";

type Tab = "audit" | "jobs";

/** The tab named in the address, or the first one the role can open. */
function tabFromHash(tabs: Tab[]): Tab {
  const named = location.hash.slice(1) as Tab;
  return tabs.includes(named) ? named : tabs[0]!;
}

/** The Activity page. */
export function ActivityPage({
  params,
  overview,
}: {
  params: URLSearchParams;
  overview: Overview | null;
}) {
  const { access } = useAdmin();
  const tabs: Tab[] = [];
  if (access.can("audit:read")) tabs.push("audit");
  if (access.can("jobs:read")) tabs.push("jobs");
  const [tab, setTab] = useState<Tab>(() => tabFromHash(tabs));

  // Back and forward follow the address
  useEffect(() => {
    const follow = () => setTab(tabFromHash(tabs));
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  });

  const open = (next: Tab) => {
    setTab(next);
    history.replaceState(
      null,
      "",
      `${location.pathname}${location.search}#${next}`,
    );
  };
  const failed = overview?.jobs.failed ?? 0;

  return (
    <div className="page">
      <PageHeader
        title="Activity"
        sub="Who changed what, and the background work the server is doing."
      />
      {tabs.length > 1 && (
        <Tabs
          label="Activity"
          idBase="activity"
          value={tab}
          onChange={open}
          tabs={tabs.map((value) =>
            value === "audit"
              ? { value, label: "Audit log" }
              : { value, label: "Jobs", count: failed || undefined },
          )}
        />
      )}
      <div
        className="tab-panel"
        role="tabpanel"
        id="activity-panel"
        aria-labelledby={`activity-tab-${tab}`}
      >
        {tab === "audit" ? <AuditLog params={params} /> : <JobsView />}
      </div>
    </div>
  );
}
