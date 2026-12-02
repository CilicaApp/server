/**
 * Moderation of shared notes (plan §13): shared links and shared notes by their metadata, and
 * revoking a link. The server can't read a shared note and never holds a note's or a link's key,
 * so there is never a preview and no way to open one from here.
 */
import { type ReactNode, useState } from "react";
import { api, withQuery } from "../api.ts";
import { bytes, date, number, plural, timestamp } from "../format.ts";
import { type Loaded, useLoad } from "../hooks.ts";
import { Alert, Badge, Button, State, type Tone } from "../ui/controls.tsx";
import type { IconName } from "../ui/icons.tsx";
import { PageHeader, Panel, StatStrip } from "../ui/layout.tsx";
import { Menu, useToast } from "../ui/overlays.tsx";
import { type Column, DataTable, TableFooter } from "../ui/table.tsx";
import { FilterChip, SectionError, useLockedItem } from "./common.tsx";
import type {
  LinkRole,
  SharedLinkRow,
  SharedSpaceRow,
  SharingOverview,
} from "./types.ts";

/** Rows per page in every table here. */
const PAGE = 50;

// ---------- Words ---------- //

/** What each link role is called, as the app says it. */
const ROLES: Record<LinkRole, string> = { 1: "Can view", 2: "Can edit" };

/** Whether a link is on, and who turned it off. */
function linkStatus(link: {
  disabledAt: string | null;
  disabledReason: SharedLinkRow["disabledReason"];
}): { tone: Tone; icon: IconName; word: string } {
  if (!link.disabledAt) return { tone: "success", icon: "ok", word: "On" };
  if (link.disabledReason === "moderation")
    return { tone: "danger", icon: "x", word: "Revoked" };
  return { tone: "neutral", icon: "pause", word: "Turned off by owner" };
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

/** The moderation page: counts, shared links and shared notes. */
export function SharingPage() {
  const overview = useLoad(() => api.get<SharingOverview>("/sharing"), []);

  // After a revoke or a refresh every count and table can change, so all of them reload
  const [tick, setTick] = useState(0);
  const changed = () => {
    overview.reload();
    setTick((n) => n + 1);
  };
  const counts = overview.data;

  return (
    <div className="page page-wide">
      <PageHeader
        title="Moderation"
        sub={
          counts
            ? `${plural(counts.sharedSpaces, "shared note")} · ${plural(counts.linksOn, "link")} on`
            : "Shared links and shared notes, by their metadata."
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
            <SectionError message={overview.error} onRetry={overview.reload} />
          </div>
        ) : (
          <StatStrip
            loading={!counts}
            tiles={[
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
        <SharedLinks tick={tick} onChanged={changed} />
        <SharedNotes tick={tick} />
        <div className="c12">
          <Alert tone="sealed" title="Shared notes stay private">
            A shared note is end-to-end encrypted. The server stores it but
            can't read it and never holds its key, so there's no preview and no
            way to open one from here. Revoking a link ends access for everyone
            using it; the owner and the people they added keep the note.
          </Alert>
        </div>
      </div>
    </div>
  );
}

// ---------- Shared links ---------- //

/** Shared links, newest first, with an on or off filter and Revoke on links that are on. */
function SharedLinks({ tick, onChanged }: { tick: number; onChanged(): void }) {
  const locked = useLockedItem();
  const toast = useToast();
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

  // The menu item confirmed it with a second click; the server asks for a fresh sign-in if needed
  const revoke = (link: SharedLinkRow) =>
    api.post(`/sharing/links/${link.id}/revoke`).then(
      () => {
        toast({
          title: `Revoked the link to ${whoseNote(link.ownerEmail)}.`,
          detail: "Everyone using it lost access.",
        });
        onChanged();
      },
      (error: unknown) =>
        toast({
          title: "Couldn't revoke the link",
          detail: error instanceof Error ? error.message : undefined,
          tone: "danger",
        }),
    );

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
                        label: "Revoke link",
                        confirmLabel: "Yes, revoke the link",
                        icon: "link",
                        danger: true,
                        separatorBefore: true,
                        onSelect: () => void revoke(row),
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
                their metadata is shown: who owns the note, the link's role and
                its guests.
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

/** Shared notes (spaces), newest first, by metadata: owner, people, size and link. */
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
