/**
 * Sharing and reports (plan §13, §16): the queue of reported links first, then shared links and
 * shared notes by their metadata. The server can't read a shared note, so there is never a
 * preview; a report opens its note only when the reporter chose to send the link's key.
 */
import { type ReactNode, useState } from "react";
import { api, withQuery } from "../api.ts";
import { ago, bytes, date, number, plural, timestamp } from "../format.ts";
import { type Loaded, useLoad } from "../hooks.ts";
import { ConfirmDialog } from "../identity.tsx";
import { followLink } from "../../../web/client/router.ts";
import { useAdmin } from "../session.tsx";
import {
  Alert,
  Badge,
  Button,
  CopyButton,
  Segmented,
  State,
  type Tone,
} from "../ui/controls.tsx";
import { Icon, type IconName } from "../ui/icons.tsx";
import {
  DrawerSection,
  KeyValues,
  PageHeader,
  Panel,
  StatStrip,
} from "../ui/layout.tsx";
import { Drawer, Menu, type MenuItem, useToast } from "../ui/overlays.tsx";
import { type Column, DataTable, TableFooter } from "../ui/table.tsx";
import { SuspendDialog } from "./accounts.tsx";
import {
  FilterChip,
  lockHint,
  SectionError,
  useLockedItem,
} from "./common.tsx";
import type {
  LinkRole,
  ReportReason,
  ReportRow,
  ReportStatus,
  SharedLinkRow,
  SharedSpaceRow,
  SharingOverview,
} from "./types.ts";

/** Rows per page in every table here. */
const PAGE = 50;

// ---------- Words ---------- //

/** What each report reason is called. */
const REASONS: Record<ReportReason, string> = {
  spam: "Spam",
  harassment: "Harassment",
  illegal: "Illegal content",
  malware: "Malware or phishing",
  other: "Something else",
};

/** What each link role is called, as the app says it. */
const ROLES: Record<LinkRole, string> = { 1: "Can view", 2: "Can edit" };

/** A status badge's parts. */
type Status = { tone: Tone; icon: IconName; word: string };

/** Whether a link is on, and who turned it off. */
function linkStatus(link: {
  disabledAt: string | null;
  disabledReason: SharedLinkRow["disabledReason"];
}): Status {
  if (!link.disabledAt) return { tone: "success", icon: "ok", word: "On" };
  if (link.disabledReason === "moderation")
    return { tone: "danger", icon: "x", word: "Revoked" };
  return { tone: "neutral", icon: "pause", word: "Turned off by owner" };
}

/** Where a report stands. */
function reportStatus(report: ReportRow): Status {
  if (report.status === "dismissed")
    return { tone: "neutral", icon: "check", word: "Dismissed" };
  if (report.status === "revoked")
    return { tone: "danger", icon: "x", word: "Link revoked" };
  return { tone: "warning", icon: "flag", word: "Open" };
}

/** The last 8 characters of an ID, for tables; the full ID is in the tooltip. */
function shortId(id: string): ReactNode {
  return (
    <span className="mono" title={id}>
      …{id.slice(-8)}
    </span>
  );
}

/** "robin@example.com's note", or "the note" when the owner is gone. */
function whoseNote(email: string | null): string {
  return email ? `${email}'s note` : "the note";
}

// ---------- Page ---------- //

/** The sharing and reports page. */
export function SharingPage() {
  const overview = useLoad(() => api.get<SharingOverview>("/sharing"), []);
  const [dialog, setDialog] = useState<ReactNode>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [status, setStatus] = useState<ReportStatus>("open");
  const [cursors, setCursors] = useState<string[]>([]);
  const before = cursors[cursors.length - 1];

  // The report queue, which the drawer and the actions share
  const reports = useLoad(
    () =>
      api.get<{ reports: ReportRow[] }>(
        withQuery("/sharing/reports", { status, before, limit: PAGE }),
      ),
    [status, before],
  );

  // After any action every count and table can change, so all of them reload
  const [tick, setTick] = useState(0);
  const changed = () => {
    reports.reload();
    overview.reload();
    setTick((n) => n + 1);
  };
  const actions = useSharingActions({ setDialog, onChanged: changed });

  const rows = reports.data?.reports ?? [];
  const openIndex = rows.findIndex((row) => row.id === openId);
  const openReport = openIndex >= 0 ? rows[openIndex]! : null;
  const counts = overview.data;

  return (
    <div className={`workspace ${openReport ? "has-drawer" : ""}`.trim()}>
      <div className="page page-wide">
        <PageHeader
          title="Sharing and reports"
          sub={
            counts
              ? `${plural(counts.openReports, "open report")} · ${plural(counts.sharedSpaces, "shared note")} · ${plural(counts.linksOn, "link")} on`
              : "Reported links, shared links and shared notes, by their metadata."
          }
          actions={
            <Button icon="retry" onClick={changed}>
              Refresh
            </Button>
          }
        />
        <div className="grid">
          {overview.error && !counts ? (
            <div className="c12">
              <SectionError
                message={overview.error}
                onRetry={overview.reload}
              />
            </div>
          ) : (
            <StatStrip
              loading={!counts}
              tiles={[
                {
                  label: "Open reports",
                  value: number(counts?.openReports ?? 0),
                },
                {
                  label: "Shared notes",
                  value: number(counts?.sharedSpaces ?? 0),
                },
                {
                  label: "People in shared notes",
                  value: number(counts?.members ?? 0),
                },
                { label: "Links on", value: number(counts?.linksOn ?? 0) },
                {
                  label: "Guests through links",
                  value: number(counts?.guests ?? 0),
                },
              ]}
            />
          )}
          <ReportQueue
            reports={reports}
            status={status}
            onStatus={(next) => {
              setStatus(next);
              setCursors([]);
              setOpenId(null);
            }}
            openId={openReport?.id ?? null}
            onOpen={(row) => setOpenId(row.id)}
            actions={actions}
            onPrevious={
              cursors.length
                ? () => setCursors(cursors.slice(0, -1))
                : undefined
            }
            onNext={
              rows.length === PAGE
                ? () => setCursors([...cursors, rows.at(-1)!.id])
                : undefined
            }
          />
          <SharedLinks tick={tick} actions={actions} />
          <SharedNotes tick={tick} />
          <div className="c12">
            <Alert tone="sealed" title="Shared notes stay encrypted">
              A shared link opens an encrypted note. The server stores it but
              can't read it, so there will never be a preview here. Reports are
              reviewed from their details and the link's metadata. A report
              includes the link's key only if the reporter chose to send it;
              only then can you open the note, the way anyone with the link
              could.
            </Alert>
          </div>
        </div>
      </div>
      {openReport && (
        <ReportDrawer
          key={openReport.id}
          report={openReport}
          actions={actions}
          onClose={() => {
            setOpenId(null);
            requestAnimationFrame(() =>
              document
                .querySelector<HTMLElement>(
                  `.tbl tbody tr[data-open="true"], .tbl tbody tr[tabindex="0"]`,
                )
                ?.focus(),
            );
          }}
          onPrevious={
            openIndex > 0 ? () => setOpenId(rows[openIndex - 1]!.id) : undefined
          }
          onNext={
            openIndex < rows.length - 1
              ? () => setOpenId(rows[openIndex + 1]!.id)
              : undefined
          }
        />
      )}
      {dialog}
    </div>
  );
}

// ---------- Actions ---------- //

/**
 * Every moderation action, with its dialog and its toast. Opening a note and revoking a link
 * confirm it's you first; dismissing is one click.
 */
function useSharingActions({
  setDialog,
  onChanged,
}: {
  setDialog(dialog: ReactNode): void;
  onChanged(): void;
}) {
  const toast = useToast();
  const close = () => setDialog(null);
  const failed = (title: string) => (error: unknown) =>
    toast({
      title,
      detail: error instanceof Error ? error.message : undefined,
      tone: "danger",
    });

  return {
    /** Opens the reported note in a new tab with the key its reporter sent. Audited. */
    reveal: (report: ReportRow) =>
      setDialog(
        <ConfirmDialog
          title={`Open ${whoseNote(report.ownerEmail)}?`}
          body="The note opens in a new tab the way anyone with the link sees it. Opening it is recorded in the audit log under your name."
          consequences={
            report.linkRole === 2
              ? [
                  "The link can edit, so anything you type changes the note for everyone in it",
                ]
              : undefined
          }
          confirmLabel="Confirm and open"
          busyLabel="Opening"
          onClose={close}
          onConfirm={async () => {
            const { url } = await api.post<{ url: string }>(
              `/sharing/reports/${report.id}/reveal`,
            );
            window.open(url, "_blank", "noopener,noreferrer");
            toast({
              title: `Opened ${whoseNote(report.ownerEmail)} in a new tab.`,
              detail: "Recorded in the audit log.",
            });
          }}
        />,
      ),

    /** Closes a report without changing the link. */
    dismiss: (report: ReportRow) =>
      api.post(`/sharing/reports/${report.id}/dismiss`).then(() => {
        toast({
          title: "Dismissed the report.",
          detail: "The link stays as it was.",
        });
        onChanged();
      }, failed("Couldn't dismiss the report")),

    /** Revokes the reported link and closes the report. */
    revokeReport: (report: ReportRow) =>
      setDialog(
        <ConfirmDialog
          title={
            report.linkOn
              ? `Revoke the link to ${whoseNote(report.ownerEmail)}?`
              : "Close the report as revoked?"
          }
          body={
            report.linkOn
              ? "Everyone using the link loses access now and the report is closed. This can't be undone; the owner can make a new link."
              : "The link is already off, so this only closes the report and records that the link was revoked."
          }
          consequences={
            report.linkOn
              ? [
                  "Guests who opened the note through the link lose access",
                  "The note's owner and the people they added keep it",
                ]
              : undefined
          }
          confirmLabel={
            report.linkOn ? "Confirm and revoke" : "Confirm and close"
          }
          busyLabel={report.linkOn ? "Revoking" : "Closing"}
          onClose={close}
          onConfirm={async () => {
            await api.post(`/sharing/reports/${report.id}/revoke`);
            toast({
              title: report.linkOn
                ? `Revoked the link to ${whoseNote(report.ownerEmail)}.`
                : "Closed the report as revoked.",
              detail: report.linkOn
                ? "Everyone using it lost access. The report is closed."
                : undefined,
            });
            onChanged();
          }}
        />,
      ),

    /** Revokes a shared link without a report. */
    revokeLink: (link: SharedLinkRow) =>
      setDialog(
        <ConfirmDialog
          title={`Revoke the link to ${whoseNote(link.ownerEmail)}?`}
          body="Everyone using the link loses access now. This can't be undone; the owner can make a new link."
          consequences={[
            ...(link.guests
              ? [
                  `${plural(link.guests, "guest")} who opened it through the link ${link.guests === 1 ? "loses" : "lose"} access`,
                ]
              : []),
            "The note's owner and the people they added keep it",
          ]}
          confirmLabel="Confirm and revoke"
          busyLabel="Revoking"
          onClose={close}
          onConfirm={async () => {
            await api.post(`/sharing/links/${link.id}/revoke`);
            toast({
              title: `Revoked the link to ${whoseNote(link.ownerEmail)}.`,
              detail: "Everyone using it lost access.",
            });
            onChanged();
          }}
        />,
      ),

    /** Suspends the note's owner with a reason, as the accounts page does, offering Undo. */
    suspendOwner: (owner: { id: string; email: string }) => {
      const restore = () =>
        api.post(`/accounts/${owner.id}/restore`).then(
          () => {
            toast({
              title: `Restored ${owner.email}.`,
              detail: "They can sign in again.",
            });
            onChanged();
          },
          failed(`Couldn't restore ${owner.email}`),
        );
      setDialog(
        <SuspendDialog
          title={`Suspend ${owner.email}?`}
          count={1}
          onClose={close}
          onSuspend={async (reason) => {
            await api.post(`/accounts/${owner.id}/suspend`, { reason });
            toast({
              title: `Suspended ${owner.email}.`,
              detail: "Signed out of every device. Their data stays.",
              action: { label: "Undo", run: () => void restore() },
            });
            onChanged();
          }}
        />,
      );
    },
  };
}

type Actions = ReturnType<typeof useSharingActions>;

/** The report actions as menu items; ones the role can't use are locked and name the role that can. */
function useReportItems(actions: Actions): (report: ReportRow) => MenuItem[] {
  const locked = useLockedItem();
  return (report) => {
    const items: MenuItem[] = [];

    // Opening the note needs the key the reporter chose to send
    if (report.withKey)
      items.push(
        locked("sharing:moderate", "open reported notes", {
          label: "Open note…",
          icon: "ext",
          onSelect: () => actions.reveal(report),
          hint: "Opens the note with the key the reporter sent. Recorded in the audit log.",
        }),
      );

    // Closing the report, either way, while it's open
    if (report.status === "open")
      items.push(
        locked("sharing:moderate", "dismiss reports", {
          label: "Dismiss",
          icon: "check",
          onSelect: () => void actions.dismiss(report),
        }),
        locked("sharing:moderate", "revoke links", {
          label: report.linkOn ? "Revoke link…" : "Close as revoked…",
          icon: "link",
          danger: true,
          separatorBefore: true,
          onSelect: () => actions.revokeReport(report),
        }),
      );

    // The owner, through the accounts operation
    if (report.ownerId && report.ownerEmail && !report.ownerSuspended) {
      const owner = { id: report.ownerId, email: report.ownerEmail };
      items.push(
        locked("accounts:write", "suspend accounts", {
          label: "Suspend owner…",
          icon: "pause",
          danger: true,
          separatorBefore: report.status !== "open",
          onSelect: () => actions.suspendOwner(owner),
        }),
      );
    }
    return items;
  };
}

// ---------- Report queue ---------- //

/** What an empty queue says, by the status shown. */
const EMPTY_QUEUE: Record<ReportStatus, { title: string; body: string }> = {
  open: {
    title: "No reports waiting",
    body: "When someone reports a shared link, it shows up here so you can review it.",
  },
  dismissed: {
    title: "No dismissed reports",
    body: "Reports closed without changing the link show up here.",
  },
  revoked: {
    title: "No revoked links",
    body: "Reports that ended with the link revoked show up here.",
  },
};

/** Reports, newest first, with a switch between open, dismissed and revoked. */
function ReportQueue({
  reports,
  status,
  onStatus,
  openId,
  onOpen,
  actions,
  onPrevious,
  onNext,
}: {
  reports: Loaded<{ reports: ReportRow[] }>;
  status: ReportStatus;
  onStatus(status: ReportStatus): void;
  openId: string | null;
  onOpen(row: ReportRow): void;
  actions: Actions;
  onPrevious?: () => void;
  onNext?: () => void;
}) {
  const items = useReportItems(actions);
  const rows = reports.data?.reports ?? [];

  const columns: Column<ReportRow>[] = [
    {
      key: "reason",
      header: "Reason",
      priority: 1,
      render: (row) => <span className="em">{REASONS[row.reason]}</span>,
    },
    {
      key: "owner",
      header: "Owner",
      priority: 1,
      render: (row) =>
        row.ownerEmail ?? <span className="sec">Account deleted</span>,
    },
    {
      key: "link",
      header: "Link",
      priority: 2,
      render: (row) =>
        row.linkOn ? (
          <Badge tone="success" icon="ok">
            On
          </Badge>
        ) : (
          <Badge tone="neutral" icon="pause">
            Off
          </Badge>
        ),
    },
    {
      key: "key",
      header: "Key",
      priority: 2,
      secondary: true,
      render: (row) => (row.withKey ? "Sent" : "Not sent"),
    },
    {
      key: "reported",
      header: "Reported",
      priority: 1,
      secondary: true,
      sorted: "descending",
      render: (row) => (
        <span title={timestamp(row.createdAt)}>{ago(row.createdAt)}</span>
      ),
    },
  ];

  return (
    <Panel
      span={12}
      flush
      label="Reports"
      title="Reports"
      sub="Newest first"
      end={
        <Segmented<ReportStatus>
          label="Report status"
          value={status}
          onChange={onStatus}
          options={[
            { value: "open", label: "Open" },
            { value: "dismissed", label: "Dismissed" },
            { value: "revoked", label: "Revoked" },
          ]}
        />
      }
    >
      <Stale loaded={reports} what="reports" />
      {reports.error && !reports.data ? (
        <LoadFailed what="reports" loaded={reports} />
      ) : (
        <DataTable
          label="Reports"
          columns={columns}
          rows={rows}
          rowKey={(row) => row.id}
          rowLabel={(row) =>
            `${REASONS[row.reason]} report about ${whoseNote(row.ownerEmail)}`
          }
          openKey={openId}
          onOpen={onOpen}
          loading={reports.loading}
          actions={(row) => (
            <Menu
              label={`Actions for the ${REASONS[row.reason].toLowerCase()} report`}
              items={[
                { label: "Open", icon: "chev-r", onSelect: () => onOpen(row) },
                ...items(row),
              ]}
            />
          )}
          empty={
            <State
              icon={status === "open" ? "ok" : "flag"}
              title={EMPTY_QUEUE[status].title}
            >
              {EMPTY_QUEUE[status].body}
            </State>
          }
        />
      )}
      <TableFooter
        summary={`${number(rows.length)} on this page · ${PAGE} per page`}
        onPrevious={onPrevious}
        onNext={onNext}
      />
    </Panel>
  );
}

// ---------- Report drawer ---------- //

/** One report: what was reported and why, the link and its owner, and the actions. */
function ReportDrawer({
  report,
  actions,
  onClose,
  onPrevious,
  onNext,
}: {
  report: ReportRow;
  actions: Actions;
  onClose(): void;
  onPrevious?: () => void;
  onNext?: () => void;
}) {
  const { access } = useAdmin();
  const items = useReportItems(actions);
  const status = reportStatus(report);
  const moderate = access.can("sharing:moderate");
  const open = report.status === "open";

  const head = (
    <>
      <div className="drawer-id">
        <span className="avatar avatar-lg avatar-svc" aria-hidden="true">
          <Icon name="flag" />
        </span>
        <h2>{REASONS[report.reason]}</h2>
        <div className="sub">
          <span className="mono">{report.id}</span>
          <CopyButton quiet text={report.id} label="Copy report ID" />
        </div>
      </div>
      <div className="drawer-badges">
        <Badge tone={status.tone} icon={status.icon}>
          {status.word}
        </Badge>
        {report.linkOn ? (
          <Badge tone="success" icon="link">
            Link on
          </Badge>
        ) : (
          <Badge tone="neutral" icon="link">
            Link off
          </Badge>
        )}
        <Badge tone={report.withKey ? "info" : "neutral"} icon="key">
          {report.withKey ? "Key sent" : "Key not sent"}
        </Badge>
        {report.ownerSuspended && (
          <Badge tone="danger" icon="pause">
            Owner suspended
          </Badge>
        )}
      </div>
      <div className="drawer-actions">
        {moderate && report.withKey && (
          <Button
            size="sm"
            icon="ext"
            title="Opens the note with the key the reporter sent. Recorded in the audit log."
            onClick={() => actions.reveal(report)}
          >
            Open note
          </Button>
        )}
        {moderate && open && (
          <>
            <Button
              size="sm"
              icon="check"
              title="Also available as POST /api/manage/v1/sharing/reports/{id}/dismiss"
              onClick={() => void actions.dismiss(report)}
            >
              Dismiss
            </Button>
            <Button
              kind="danger"
              size="sm"
              icon="link"
              onClick={() => actions.revokeReport(report)}
            >
              {report.linkOn ? "Revoke link" : "Close as revoked"}
            </Button>
          </>
        )}
        <span className="end">
          <Menu
            label="More actions for this report"
            items={[
              {
                label: "Copy link ID",
                icon: "copy",
                onSelect: () =>
                  void navigator.clipboard.writeText(report.linkId),
              },
              ...items(report),
            ]}
          />
        </span>
      </div>
    </>
  );

  return (
    <Drawer
      label={`${REASONS[report.reason]} report`}
      type="Report"
      onClose={onClose}
      onPrevious={onPrevious}
      onNext={onNext}
      head={head}
    >
      <div className="drawer-sections">
        {!moderate && (
          <p className="muted">
            {lockHint("sharing:moderate", "act on reports")}
          </p>
        )}
        <DrawerSection title="What the reporter wrote">
          {report.details ? (
            report.details
              .split(/\n+/)
              .filter((line) => line.trim())
              .map((line, index) => <p key={index}>{line}</p>)
          ) : (
            <p className="muted">They didn't add any details.</p>
          )}
        </DrawerSection>
        <DrawerSection title="Report">
          <KeyValues
            items={[
              ["Reason", REASONS[report.reason]],
              ["Reported", timestamp(report.createdAt)],
              [
                "Reporter",
                report.reporterId ? (
                  <AccountLink id={report.reporterId} />
                ) : (
                  "Someone without an account"
                ),
              ],
              [
                "Link's key",
                report.withKey
                  ? "Sent, so the note can be opened"
                  : "Not sent, so the note can't be opened",
              ],
              ["Status", status.word],
              ...(report.resolvedAt
                ? ([
                    ["Closed", timestamp(report.resolvedAt)],
                    [
                      "Closed by",
                      report.resolvedBy ? (
                        <span className="mono">{report.resolvedBy}</span>
                      ) : (
                        "—"
                      ),
                    ],
                  ] as Array<[string, ReactNode]>)
                : []),
            ]}
          />
        </DrawerSection>
        <DrawerSection title="Link and note">
          <KeyValues
            items={[
              [
                "Owner",
                report.ownerId && report.ownerEmail ? (
                  <AccountLink id={report.ownerId} label={report.ownerEmail} />
                ) : (
                  "The owner's account is deleted"
                ),
              ],
              ["Owner status", report.ownerSuspended ? "Suspended" : "Active"],
              ["Link role", ROLES[report.linkRole]],
              ["Link", report.linkOn ? "On" : "Off"],
              ["Link ID", <span className="mono">{report.linkId}</span>],
              ["Note ID", <span className="mono">{report.spaceId}</span>],
            ]}
          />
        </DrawerSection>
        <Alert tone="sealed" title="This note is end-to-end encrypted">
          This link opens an encrypted note. The server stores it but can't read
          it, so there's nothing to preview. Review the report and the link's
          metadata instead.
          {report.withKey
            ? " The reporter sent the link's key, so you can open the note the way anyone with the link could."
            : " The reporter didn't send the link's key, so the note can't be opened from here."}
        </Alert>
      </div>
    </Drawer>
  );
}

/** An account, linked to its drawer when the role opens Accounts. */
function AccountLink({ id, label }: { id: string; label?: string }) {
  const { access } = useAdmin();
  const text = label ?? <span className="mono">{id}</span>;
  if (!access.opens("accounts")) return <>{text}</>;
  return (
    <a href={`/admin/accounts/${id}`} onClick={followLink}>
      {text}
    </a>
  );
}

// ---------- Shared links ---------- //

/** Shared links, newest first, with an on or off filter and Revoke on links that are on. */
function SharedLinks({ tick, actions }: { tick: number; actions: Actions }) {
  const locked = useLockedItem();
  const [state, setState] = useState<"on" | "off" | "">("");
  const [cursors, setCursors] = useState<string[]>([]);
  const before = cursors[cursors.length - 1];
  const links = useLoad(
    () =>
      api.get<{ links: SharedLinkRow[] }>(
        withQuery("/sharing/links", { state, before, limit: PAGE }),
      ),
    [state, before, tick],
  );
  const rows = links.data?.links ?? [];
  const filter = (next: "on" | "off" | "") => {
    setState(next);
    setCursors([]);
  };

  const columns: Column<SharedLinkRow>[] = [
    {
      key: "link",
      header: "Link",
      priority: 1,
      render: (row) => shortId(row.id),
    },
    {
      key: "owner",
      header: "Owner",
      priority: 1,
      render: (row) => row.ownerEmail,
    },
    {
      key: "role",
      header: "Role",
      priority: 2,
      render: (row) => ROLES[row.role],
    },
    {
      key: "state",
      header: "State",
      priority: 1,
      render: (row) => {
        const status = linkStatus(row);
        return (
          <Badge tone={status.tone} icon={status.icon}>
            {status.word}
          </Badge>
        );
      },
    },
    {
      key: "guests",
      header: "Guests",
      priority: 3,
      numeric: true,
      render: (row) => number(row.guests),
    },
    {
      key: "reports",
      header: "Reports",
      priority: 2,
      numeric: true,
      render: (row) => number(row.reports),
    },
    {
      key: "created",
      header: "Created",
      priority: 2,
      secondary: true,
      sorted: "descending",
      render: (row) => (
        <span title={timestamp(row.createdAt)}>{date(row.createdAt)}</span>
      ),
    },
  ];

  return (
    <Panel span={12} flush label="Shared links" title="Shared links">
      <div className="toolbar">
        <FilterChip
          name="State"
          value={state}
          onChange={filter}
          options={[
            { value: "on", label: "On", icon: "ok" },
            { value: "off", label: "Off", icon: "pause" },
          ]}
        />
      </div>
      <Stale loaded={links} what="shared links" />
      {links.error && !links.data ? (
        <LoadFailed what="shared links" loaded={links} />
      ) : (
        <DataTable
          label="Shared links"
          density="compact"
          columns={columns}
          rows={rows}
          rowKey={(row) => row.id}
          rowLabel={(row) => `Link to ${whoseNote(row.ownerEmail)}`}
          loading={links.loading}
          actions={(row) => (
            <Menu
              label={`Actions for the link to ${whoseNote(row.ownerEmail)}`}
              items={[
                {
                  label: "Copy link ID",
                  icon: "copy",
                  onSelect: () => void navigator.clipboard.writeText(row.id),
                },
                ...(!row.disabledAt
                  ? [
                      locked("sharing:moderate", "revoke links", {
                        label: "Revoke link…",
                        icon: "link",
                        danger: true,
                        separatorBefore: true,
                        onSelect: () => actions.revokeLink(row),
                        hint: "Also available as POST /api/manage/v1/sharing/links/{id}/revoke",
                      }),
                    ]
                  : []),
              ]}
            />
          )}
          empty={
            state ? (
              <State
                icon="filter"
                title={state === "on" ? "No links are on" : "No links are off"}
                actions={
                  <Button size="sm" onClick={() => filter("")}>
                    Clear filters
                  </Button>
                }
              >
                {state === "on"
                  ? "Every shared link has been turned off or revoked."
                  : "Links their owners turn off, or that you revoke, show up here."}
              </State>
            ) : (
              <State icon="link" title="No shared links yet">
                Links appear here when people share a note with a link. Only
                their metadata is shown: who owns the note, the link's role, its
                guests and reports.
              </State>
            )
          }
        />
      )}
      <TableFooter
        summary={`${number(rows.length)} on this page · ${PAGE} per page`}
        onPrevious={
          cursors.length ? () => setCursors(cursors.slice(0, -1)) : undefined
        }
        onNext={
          rows.length === PAGE
            ? () => setCursors([...cursors, rows.at(-1)!.createdAt])
            : undefined
        }
      />
    </Panel>
  );
}

// ---------- Shared notes ---------- //

/** Shared notes (spaces), newest first, by metadata: owner, people, size, link and reports. */
function SharedNotes({ tick }: { tick: number }) {
  const [cursors, setCursors] = useState<string[]>([]);
  const before = cursors[cursors.length - 1];
  const spaces = useLoad(
    () =>
      api.get<{ spaces: SharedSpaceRow[] }>(
        withQuery("/sharing/spaces", { before, limit: PAGE }),
      ),
    [before, tick],
  );
  const rows = spaces.data?.spaces ?? [];

  const columns: Column<SharedSpaceRow>[] = [
    {
      key: "note",
      header: "Note",
      priority: 1,
      render: (row) => shortId(row.id),
    },
    {
      key: "owner",
      header: "Owner",
      priority: 1,
      render: (row) => row.ownerEmail,
    },
    {
      key: "people",
      header: "People",
      priority: 1,
      numeric: true,
      render: (row) => number(row.members),
    },
    {
      key: "size",
      header: "Stored",
      priority: 3,
      numeric: true,
      secondary: true,
      render: (row) => bytes(Number(row.bytes)),
    },
    {
      key: "link",
      header: "Link",
      priority: 2,
      render: (row) =>
        row.linkRole ? (
          ROLES[row.linkRole]
        ) : (
          <span className="sec">No link</span>
        ),
    },
    {
      key: "reports",
      header: "Open reports",
      priority: 2,
      numeric: true,
      render: (row) =>
        row.openReports ? (
          <Badge tone="warning" icon="flag">
            {number(row.openReports)}
          </Badge>
        ) : (
          "0"
        ),
    },
    {
      key: "created",
      header: "Shared",
      priority: 2,
      secondary: true,
      sorted: "descending",
      render: (row) => (
        <span title={timestamp(row.createdAt)}>{date(row.createdAt)}</span>
      ),
    },
  ];

  return (
    <Panel span={12} flush label="Shared notes" title="Shared notes">
      <Stale loaded={spaces} what="shared notes" />
      {spaces.error && !spaces.data ? (
        <LoadFailed what="shared notes" loaded={spaces} />
      ) : (
        <DataTable
          label="Shared notes"
          density="compact"
          columns={columns}
          rows={rows}
          rowKey={(row) => row.id}
          rowLabel={(row) => whoseNote(row.ownerEmail)}
          loading={spaces.loading}
          empty={
            <State icon="users" title="No shared notes yet">
              Notes appear here when people share them with others or with a
              link. The server sees who is in them and how big they are, never
              what they say.
            </State>
          }
        />
      )}
      <TableFooter
        summary={`${number(rows.length)} on this page · ${PAGE} per page`}
        onPrevious={
          cursors.length ? () => setCursors(cursors.slice(0, -1)) : undefined
        }
        onNext={
          rows.length === PAGE
            ? () => setCursors([...cursors, rows.at(-1)!.createdAt])
            : undefined
        }
      />
    </Panel>
  );
}

// ---------- Load states ---------- //

/** Says the rows are from an earlier load when a refresh failed. */
function Stale({ loaded, what }: { loaded: Loaded<unknown>; what: string }) {
  if (!loaded.error || !loaded.data) return null;
  return (
    <div className="panel-alert">
      <Alert
        tone="warning"
        title={`Showing ${what} from ${loaded.loadedAt?.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`}
      >
        Couldn't refresh: {loaded.error}
      </Alert>
    </div>
  );
}

/** A table that couldn't load, with Try again. */
function LoadFailed({
  what,
  loaded,
}: {
  what: string;
  loaded: Loaded<unknown>;
}) {
  return (
    <State
      icon="alert"
      bad
      title={`Couldn't load ${what}`}
      actions={
        <Button size="sm" icon="retry" onClick={loaded.reload}>
          Try again
        </Button>
      }
    >
      {loaded.error}
    </State>
  );
}
