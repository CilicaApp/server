/**
 * Accounts: search and filter, act on many at once, and inspect one in the drawer (profile, plan
 * and usage, devices, sessions, organisations, audit), with every account action. Content is
 * never shown: the server doesn't have it.
 */
import { useEffect, useState } from "react";
import { api, withQuery } from "../api.ts";
import {
  ago,
  bytes,
  date,
  hours,
  initials,
  number,
  plural,
  timestamp,
} from "../format.ts";
import { useDebounced, useLoad, useRemembered } from "../hooks.ts";
import { ConfirmDialog } from "../identity.tsx";
import { followLink, navigate } from "../../../web/client/router.ts";
import type { Scope } from "../../../manage/scopes.ts";
import { useAdmin } from "../session.tsx";
import { useCrumb } from "../shell.tsx";
import {
  Alert,
  Badge,
  Button,
  ConfirmButton,
  CopyButton,
  FieldGroup,
  Meter,
  PlanPill,
  RoleTag,
  SelectField,
  State,
  Switch,
  Tabs,
  TextField,
  type Tone,
} from "../ui/controls.tsx";
import { Icon, type IconName } from "../ui/icons.tsx";
import { DrawerSection, KeyValues, PageHeader, Panel } from "../ui/layout.tsx";
import { Drawer, Menu, Presence, useToast } from "../ui/overlays.tsx";
import { SelectionTray } from "../ui/tray.tsx";
import {
  type Column,
  DataTable,
  type Density,
  TableFooter,
} from "../ui/table.tsx";
import { AuditList, type AuditPage } from "./audit.tsx";
import {
  downloadJson,
  FilterChip,
  FormDialog,
  useLockedItem,
} from "./common.tsx";
import type {
  AccountDetail,
  AccountRow,
  AccountUsage,
  Device,
  Entitlement,
  Plan,
  SessionRow,
} from "./types.ts";

// ---------- Status ---------- //

/**
 * The scope changing an account needs. An admin's account is only changed by those who manage
 * admins, as the API enforces.
 */
function changeScope(row: { role?: string | null }): Scope {
  return row.role && row.role !== "user" ? "admins:manage" : "accounts:write";
}

/** An account's one status: the most serious wins in the table. */
export function accountStatus(account: {
  suspended: boolean | null;
  suspendedReason: string | null;
  emailVerified: boolean;
}): { tone: Tone; icon: IconName; word: string } {
  if (account.suspended && account.suspendedReason === "Deleting")
    return { tone: "danger", icon: "trash", word: "Deleting" };
  if (account.suspended)
    return { tone: "danger", icon: "pause", word: "Suspended" };
  if (!account.emailVerified)
    return { tone: "info", icon: "mail", word: "Unverified" };
  return { tone: "success", icon: "ok", word: "Active" };
}

/** What the list asks the server for. */
interface Filters {
  search: string;
  status: "active" | "suspended" | "";
  role: "admins" | "owner" | "admin" | "support" | "billing" | "user" | "";
}

// ---------- Page ---------- //

/** The accounts page. `openId` is the account whose drawer is open, from the URL. */
export function AccountsPage({
  openId,
  params,
}: {
  openId: string | null;
  params: URLSearchParams;
}) {
  const { access } = useAdmin();
  const toast = useToast();
  const locked = useLockedItem();
  const [density, setDensity] = useRemembered<Density>(
    "density.accounts",
    "regular",
    ["regular", "compact"],
  );
  const [search, setSearch] = useState(params.get("q") ?? "");
  const settled = useDebounced(search.trim(), 250);
  const filters: Filters = {
    search: settled,
    status: (params.get("status") as Filters["status"]) ?? "",
    role: (params.get("role") as Filters["role"]) ?? "",
  };
  const [cursors, setCursors] = useState<string[]>([]);
  const before = cursors[cursors.length - 1];
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<React.ReactNode>(null);

  // Filters live in the URL so a view can be shared
  const setFilter = (next: Partial<Filters>) => {
    const merged = { ...filters, search: search.trim(), ...next };
    setCursors([]);
    setSelected(new Set());
    navigate(
      withQuery(openId ? `/admin/people/${openId}` : "/admin/people", {
        q: merged.search,
        status: merged.status,
        role: merged.role,
      }),
      { replace: true },
    );
  };
  useEffect(() => {
    if (settled !== (params.get("q") ?? "")) setFilter({ search: settled });
  }, [settled]);

  const list = useLoad(
    () =>
      api.get<{ accounts: AccountRow[]; next: string | null }>(
        withQuery("/accounts", {
          search: filters.search,
          suspended:
            filters.status === "" ? undefined : filters.status === "suspended",
          role: filters.role === "admins" ? undefined : filters.role,
          before,
          limit: 50,
        }),
      ),
    [filters.search, filters.status, filters.role, before],
  );
  const rows = (list.data?.accounts ?? []).filter(
    (row) => filters.role !== "admins" || (row.role && row.role !== "user"),
  );
  const filtered = !!(filters.search || filters.status || filters.role);
  const query = withQuery("", {
    q: filters.search,
    status: filters.status,
    role: filters.role,
  });
  const open = (id: string | null) =>
    navigate(`${id ? `/admin/people/${id}` : "/admin/people"}${query}`);
  const openIndex = rows.findIndex((row) => row.id === openId);

  // Actions shared by the row menu, the selection tray and the card
  const actions = accountActions({
    toast,
    reload: list.reload,
    setDialog,
    onDeleted: () => open(null),
  });
  // Rows shimmer while a sign-out runs on them (design system: Instant actions)
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const signOutNow = async (targets: AccountRef[], done?: () => void) => {
    setPending(new Set(targets.map((target) => target.id)));
    await actions.signOut(targets, done);
    setPending(new Set());
  };

  const columns: Column<AccountRow>[] = [
    {
      key: "account",
      header: "Account",
      priority: 1,
      render: (row) => (
        <div className="who">
          <span className="avatar" aria-hidden="true">
            {initials(row.name || row.email)}
          </span>
          <span className="em">{row.email}</span>
        </div>
      ),
    },
    {
      key: "name",
      header: "Name",
      priority: 3,
      secondary: true,
      render: (row) => row.name || "—",
    },
    {
      key: "role",
      header: "Role",
      priority: 2,
      render: (row) =>
        row.role && row.role !== "user" ? (
          <RoleTag role={row.role} />
        ) : (
          <span className="sec">—</span>
        ),
    },
    {
      key: "status",
      header: "Status",
      priority: 1,
      render: (row) => {
        const status = accountStatus(row);
        return (
          <Badge tone={status.tone} icon={status.icon}>
            {status.word}
          </Badge>
        );
      },
    },
    {
      key: "twofactor",
      header: "Two-factor",
      priority: 3,
      secondary: true,
      render: (row) => (row.twoFactorEnabled ? "On" : "Off"),
    },
    {
      key: "created",
      header: "Created",
      priority: 1,
      secondary: true,
      sorted: "descending",
      render: (row) => (
        <span title={timestamp(row.createdAt)}>{date(row.createdAt)}</span>
      ),
    },
  ];

  const selectedRows = rows.filter((row) => selected.has(row.id));
  return (
    <div className="workspace">
      <div className="page page-wide">
        <PageHeader
          title="People"
          sub={
            list.data
              ? `${plural(rows.length, "account")} on this page${filtered ? " match these filters" : ""}`
              : "Loading"
          }
          actions={
            access.can("accounts:write") && (
              <Button
                kind="primary"
                icon="plus"
                onClick={() =>
                  setDialog(
                    <CreateAccountDialog
                      onClose={() => setDialog(null)}
                      onCreated={(id) => {
                        list.reload();
                        open(id);
                      }}
                    />,
                  )
                }
              >
                Create account
              </Button>
            )
          }
        />
        <Panel flush label="Accounts">
          <div className="toolbar">
            <TextField
              icon="search"
              data-page-search
              aria-label="Search accounts"
              placeholder="Search by email, name or ID"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <FilterChip
              name="Status"
              value={filters.status}
              onChange={(status) => setFilter({ status })}
              options={[
                { value: "active", label: "Not suspended", icon: "ok" },
                { value: "suspended", label: "Suspended", icon: "pause" },
              ]}
            />
            <FilterChip
              name="Role"
              value={filters.role}
              onChange={(role) => setFilter({ role })}
              options={[
                { value: "admins", label: "Any admin role", icon: "shield" },
                { value: "owner", label: "Owner", icon: "crown" },
                { value: "admin", label: "Admin", icon: "shield" },
                { value: "support", label: "Support", icon: "buoy" },
                { value: "billing", label: "Billing", icon: "receipt" },
                { value: "user", label: "No role", icon: "users" },
              ]}
            />
            <span className="end">
              <Menu
                label="Table density"
                items={[
                  {
                    label: density === "regular" ? "Regular (on)" : "Regular",
                    icon: "filter",
                    onSelect: () => setDensity("regular"),
                  },
                  {
                    label: density === "compact" ? "Compact (on)" : "Compact",
                    icon: "filter",
                    onSelect: () => setDensity("compact"),
                  },
                ]}
                trigger={({ open: menuOpen, toggle, ref, menuId }) => (
                  <button
                    ref={ref}
                    type="button"
                    className="iconbtn"
                    aria-label="Table density"
                    title="Table density"
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    aria-controls={menuOpen ? menuId : undefined}
                    onClick={toggle}
                  >
                    <Icon name="filter" />
                  </button>
                )}
              />
            </span>
          </div>
          {list.error && list.data && (
            <div className="panel-alert">
              <Alert
                tone="warning"
                title={`Showing accounts from ${list.loadedAt?.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`}
              >
                Couldn't refresh: {list.error}
              </Alert>
            </div>
          )}
          {list.error && !list.data ? (
            <State
              icon="alert"
              bad
              title="Couldn't load accounts"
              actions={
                <>
                  <Button size="sm" icon="retry" onClick={list.reload}>
                    Try again
                  </Button>
                  {access.opens("system") && (
                    <a
                      className="btn btn-quiet btn-sm"
                      href="/admin/system"
                      onClick={followLink}
                    >
                      Open System
                    </a>
                  )}
                </>
              }
            >
              {list.error}
            </State>
          ) : (
            <DataTable
              label="Accounts"
              columns={columns}
              rows={rows}
              rowKey={(row) => row.id}
              rowLabel={(row) => row.email}
              openKey={openId}
              onOpen={(row) => open(row.id)}
              selected={access.can("accounts:write") ? selected : undefined}
              onSelect={setSelected}
              loading={list.loading}
              density={density}
              pending={pending}
              peek={(row) => <AccountPeek row={row} />}
              actions={(row) => (
                <Menu
                  label={`Actions for ${row.email}`}
                  items={[
                    {
                      label: "Open",
                      icon: "chev-r",
                      onSelect: () => open(row.id),
                    },
                    locked(changeScope(row), "sign accounts out", {
                      label: "Sign out everywhere",
                      confirmLabel: "Yes, sign out everywhere",
                      icon: "logout",
                      onSelect: () => void signOutNow([row]),
                      hint: "Also available as POST /api/manage/v1/accounts/{id}/sign-out",
                    }),
                    row.suspended
                      ? locked(changeScope(row), "restore accounts", {
                          label: "Restore",
                          icon: "undo",
                          onSelect: () => actions.restore(row),
                        })
                      : locked(changeScope(row), "suspend accounts", {
                          label: "Suspend…",
                          icon: "pause",
                          onSelect: () => actions.suspend([row]),
                          danger: true,
                          separatorBefore: true,
                        }),
                    locked(changeScope(row), "delete accounts", {
                      label: "Delete account…",
                      icon: "trash",
                      danger: true,
                      separatorBefore: !!row.suspended,
                      onSelect: () => actions.remove(row),
                    }),
                  ]}
                />
              )}
              empty={
                filtered ? (
                  <State
                    icon="search"
                    title={
                      filters.search
                        ? `No accounts match "${filters.search}"`
                        : "No accounts match these filters"
                    }
                    actions={
                      <Button
                        size="sm"
                        onClick={() => {
                          setSearch("");
                          setFilter({ search: "", status: "", role: "" });
                        }}
                      >
                        Clear filters
                      </Button>
                    }
                  >
                    Check the spelling, or search by account ID instead.
                  </State>
                ) : (
                  <State icon="users" title="No accounts yet">
                    Accounts appear here when people sign up, or when you or a
                    service create them.
                  </State>
                )
              }
            />
          )}
          <TableFooter
            summary={`${number(rows.length)} on this page · 50 per page`}
            onPrevious={
              cursors.length
                ? () => setCursors(cursors.slice(0, -1))
                : undefined
            }
            onNext={
              list.data?.next
                ? () => setCursors([...cursors, list.data!.next!])
                : undefined
            }
          />
        </Panel>
        {access.can("accounts:write") && (
          <SelectionTray
            names={selectedRows.map((row) => row.name || row.email)}
            noun={["account", "accounts"]}
            onClear={() => setSelected(new Set())}
          >
            <ConfirmButton
              kind="secondary"
              icon="logout"
              confirmLabel={`Yes, sign out ${plural(selected.size, "account")}`}
              onConfirm={() =>
                void signOutNow(selectedRows, () => setSelected(new Set()))
              }
            >
              Sign out everywhere
            </ConfirmButton>
            <Button
              size="sm"
              icon="pause"
              onClick={() =>
                actions.suspend(selectedRows, () => setSelected(new Set()))
              }
            >
              Suspend…
            </Button>
          </SelectionTray>
        )}
      </div>
      <Presence>
        {openId && (
          <AccountDrawer
            key={openId}
            id={openId}
            onClose={() => {
              open(null);
              requestAnimationFrame(() =>
                document
                  .querySelector<HTMLElement>(
                    `.tbl tbody tr[data-open="true"], .tbl tbody tr[tabindex="0"]`,
                  )
                  ?.focus(),
              );
            }}
            onPrevious={
              openIndex > 0 ? () => open(rows[openIndex - 1]!.id) : undefined
            }
            onNext={
              openIndex >= 0 && openIndex < rows.length - 1
                ? () => open(rows[openIndex + 1]!.id)
                : undefined
            }
            actions={actions}
            onChanged={list.reload}
          />
        )}
      </Presence>
      <Presence>{dialog}</Presence>
    </div>
  );
}

// ---------- Actions ---------- //

/**
 * A person's card for another page's stack (an organisation's member): the same
 * card as on People, with its own dialogs, so the page underneath stays where it was.
 */
export function PersonCard({ id, onClose }: { id: string; onClose(): void }) {
  const toast = useToast();
  const [dialog, setDialog] = useState<React.ReactNode>(null);
  const actions = accountActions({
    toast,
    reload: () => undefined,
    setDialog,
    onDeleted: onClose,
  });
  return (
    <>
      <AccountDrawer
        id={id}
        onClose={onClose}
        actions={actions}
        onChanged={() => undefined}
      />
      <Presence>{dialog}</Presence>
    </>
  );
}

/** What resting the pointer on an account row shows: who, their state and when they joined. */
function AccountPeek({ row }: { row: AccountRow }) {
  const status = accountStatus(row);
  return (
    <>
      <div className="peek-id">
        <span className="avatar avatar-lg" aria-hidden="true">
          {initials(row.name || row.email)}
        </span>
        <div>
          <b>{row.name || row.email}</b>
          {row.name && <span>{row.email}</span>}
        </div>
      </div>
      <div className="peek-badges">
        <Badge tone={status.tone} icon={status.icon}>
          {status.word}
        </Badge>
        {row.role && row.role !== "user" && <RoleTag role={row.role} />}
      </div>
      <KeyValues
        items={[
          ["Joined", date(row.createdAt)],
          ["Two-factor", row.twoFactorEnabled ? "On" : "Off"],
          ...(row.suspended && row.suspendedReason
            ? [["Suspended for", row.suspendedReason] as [string, string]]
            : []),
        ]}
      />
    </>
  );
}

type AccountRef = { id: string; email: string };

/**
 * Every account action, with its dialog and its toast. Routine actions are one click with Undo;
 * deleting names its consequences, asks for the email and asks for the passkey.
 */
function accountActions({
  toast,
  reload,
  setDialog,
  onDeleted,
}: {
  toast: ReturnType<typeof useToast>;
  reload(): void;
  setDialog(dialog: React.ReactNode): void;
  onDeleted(): void;
}) {
  const close = () => setDialog(null);
  const failed = (title: string) => (error: unknown) =>
    toast({
      title,
      detail: error instanceof Error ? error.message : undefined,
      tone: "danger",
    });

  const restore = async (account: AccountRef) => {
    await api.post(`/accounts/${account.id}/restore`).then(
      () => {
        toast({
          title: `Restored ${account.email}.`,
          detail: "They can sign in again.",
        });
        reload();
      },
      failed(`Couldn't restore ${account.email}`),
    );
  };

  return {
    restore,

    /** Signs accounts out of every device, at once. The button or menu item confirmed it. */
    signOut: async (accounts: AccountRef[], done?: () => void) => {
      try {
        for (const account of accounts)
          await api.post(`/accounts/${account.id}/sign-out`);
        toast({
          title:
            accounts.length === 1
              ? `Signed ${accounts[0]!.email} out everywhere.`
              : `Signed ${plural(accounts.length, "account")} out everywhere.`,
          detail: "Their data stays, and they can sign in again straight away.",
        });
        done?.();
        reload();
      } catch (error) {
        failed(
          accounts.length === 1
            ? `Couldn't sign ${accounts[0]!.email} out`
            : "Couldn't sign every account out",
        )(error);
      }
    },

    /** Suspends accounts with a reason, offering Undo. Over 10 at once asks for identity too. */
    suspend: (accounts: AccountRef[], done?: () => void) => {
      const title =
        accounts.length === 1
          ? `Suspend ${accounts[0]!.email}?`
          : `Suspend ${plural(accounts.length, "account")}?`;
      const run = async (reason: string) => {
        for (const account of accounts)
          await api.post(`/accounts/${account.id}/suspend`, { reason });
        toast({
          title:
            accounts.length === 1
              ? `Suspended ${accounts[0]!.email}.`
              : `Suspended ${plural(accounts.length, "account")}.`,
          detail: "Signed out of every device. Their data stays.",
          action: {
            label: "Undo",
            run: () => void Promise.all(accounts.map(restore)),
          },
        });
        done?.();
        reload();
      };
      setDialog(
        <SuspendDialog
          title={title}
          count={accounts.length}
          onClose={close}
          onSuspend={run}
        />,
      );
    },

    /** Deletes an account after naming what happens, the typed email and the passkey. */
    remove: (
      account: AccountRef & { devices?: number; storageBytes?: number },
    ) =>
      setDialog(
        <ConfirmDialog
          title={`Delete ${account.email}?`}
          body="The account is closed now and everything the server holds for it is erased within minutes. This can't be undone. Copies on the person's own devices aren't touched."
          consequences={[
            ...(account.devices
              ? [
                  `${plural(account.devices, "device")} ${account.devices === 1 ? "is" : "are"} signed out and ${account.devices === 1 ? "its keys" : "their keys"} removed`,
                ]
              : []),
            ...(account.storageBytes
              ? [`${bytes(account.storageBytes)} of encrypted data is erased`]
              : []),
            "Notes it shared stop opening for others",
          ]}
          typed={account.email}
          typedLabel="Type the email to confirm"
          confirmLabel="Confirm and delete"
          busyLabel="Deleting"
          onClose={close}
          onConfirm={async () => {
            await api.delete(`/accounts/${account.id}`);
            toast({
              title: `Deleted ${account.email}.`,
              detail: "The server is erasing its data now.",
            });
            onDeleted();
            reload();
          }}
        />,
      ),

    /** Turns off two-factor for someone who lost their authenticator. Asks for identity. */
    resetTwoFactor: (account: AccountRef, changed: () => void) =>
      setDialog(
        <ConfirmDialog
          title={`Reset two-factor for ${account.email}?`}
          body="Two-factor is turned off for this account. Their passkeys and password keep working, and they can set two-factor up again from the app."
          confirmLabel="Confirm and reset"
          busyLabel="Resetting"
          onClose={close}
          onConfirm={async () => {
            await api.post(`/accounts/${account.id}/reset-two-factor`);
            toast({ title: `Reset two-factor for ${account.email}.` });
            changed();
          }}
        />,
      ),

    /** Sends the address confirmation link again. */
    resendVerification: async (account: AccountRef) =>
      api.post(`/accounts/${account.id}/resend-verification`).then(
        () =>
          toast({
            title: `Sent the confirmation link to ${account.email} again.`,
          }),
        failed(`Couldn't send the link to ${account.email}`),
      ),

    /** Downloads everything the server knows about the account, as metadata. */
    exportMetadata: async (account: AccountRef) =>
      api.get(`/accounts/${account.id}/export`).then(
        (data) => {
          downloadJson(`cilica-account-${account.id}.json`, data);
          toast({
            title: `Exported the metadata of ${account.email}.`,
            detail: "Content isn't included; the server can't read it.",
          });
        },
        failed(`Couldn't export ${account.email}`),
      ),

    setDialog,
  };
}

type Actions = ReturnType<typeof accountActions>;

/** Asks for the reason a suspension is recorded with. */
function SuspendDialog({
  title,
  count,
  onClose,
  onSuspend,
}: {
  title: string;
  count: number;
  onClose(): void;
  onSuspend(reason: string): Promise<void>;
}) {
  const [reason, setReason] = useState("");
  const field = (
    <FieldGroup
      label="Reason"
      help="Recorded in the audit log and shown to other admins."
    >
      {({ id, describedBy }) => (
        <TextField
          id={id}
          autoFocus
          aria-describedby={describedBy}
          maxLength={500}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      )}
    </FieldGroup>
  );
  const body =
    "They're signed out of every device now and can't sign in until restored. Their data stays.";
  if (count > 10)
    return (
      <ConfirmDialog
        title={title}
        body={body}
        typed={String(count)}
        typedLabel="Type the number of accounts to confirm"
        confirmLabel={`Confirm and suspend ${count}`}
        busyLabel="Suspending"
        onClose={onClose}
        onConfirm={() => onSuspend(reason.trim() || "Suspended by an admin")}
      >
        {field}
      </ConfirmDialog>
    );
  return (
    <FormDialog
      title={title}
      intro={body}
      submitLabel={count === 1 ? "Suspend" : `Suspend ${count}`}
      busyLabel="Suspending"
      danger
      disabled={!reason.trim()}
      onClose={onClose}
      onSubmit={() => onSuspend(reason.trim())}
    >
      {field}
    </FormDialog>
  );
}

/** Creates an account and emails the person an invite to choose their password. */
function CreateAccountDialog({
  onClose,
  onCreated,
}: {
  onClose(): void;
  onCreated(id: string): void;
}) {
  const toast = useToast();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [invite, setInvite] = useState(true);
  return (
    <FormDialog
      title="Create an account"
      intro="Their device creates their encryption keys when they first sign in, so the server never holds them."
      submitLabel="Create account"
      busyLabel="Creating"
      disabled={!email.includes("@") || !name.trim()}
      onClose={onClose}
      onSubmit={async () => {
        const created = await api.post<{ id: string; email: string }>(
          "/accounts",
          { email: email.trim(), name: name.trim(), sendInvite: invite },
        );
        toast({
          title: `Created ${created.email}.`,
          detail: invite
            ? "We emailed them a link to choose their password."
            : undefined,
        });
        onCreated(created.id);
      }}
    >
      <FieldGroup label="Email">
        {({ id }) => (
          <TextField
            id={id}
            type="email"
            autoFocus
            autoComplete="off"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        )}
      </FieldGroup>
      <FieldGroup label="Name">
        {({ id }) => (
          <TextField
            id={id}
            autoComplete="off"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        )}
      </FieldGroup>
      <div className="setrow">
        <div>
          <div className="t" id="send-invite">
            Email an invite
          </div>
          <div className="d">
            They choose a password from it, then sign in. The link lasts 7 days.
          </div>
        </div>
        <Switch
          checked={invite}
          onChange={setInvite}
          labelledBy="send-invite"
        />
      </div>
    </FormDialog>
  );
}

// ---------- Drawer ---------- //

type Section =
  "overview" | "plan" | "devices" | "sessions" | "organizations" | "audit";

/** One account: identity, badges, the two common actions and the rest in the menu, then tabs. */
function AccountDrawer({
  id,
  onClose,
  onPrevious,
  onNext,
  actions,
  onChanged,
}: {
  id: string;
  onClose(): void;
  onPrevious?: () => void;
  onNext?: () => void;
  actions: Actions;
  onChanged(): void;
}) {
  const { access } = useAdmin();
  const locked = useLockedItem();
  const [section, setSection] = useState<Section>("overview");
  const [signingOut, setSigningOut] = useState(false);
  const account = useLoad(
    () => api.get<AccountDetail>(`/accounts/${id}`),
    [id],
  );
  useCrumb(account.data?.email);
  const data = account.data;
  const changed = () => {
    account.reload();
    onChanged();
  };
  const reactions = {
    ...actions,
    restore: async (ref: AccountRef) => {
      await actions.restore(ref);
      account.reload();
    },
  };

  const head = data ? (
    <>
      <div className="drawer-id">
        <span className="avatar avatar-lg" aria-hidden="true">
          {initials(data.name || data.email)}
        </span>
        <h2>{data.email}</h2>
        <div className="sub">
          <span>{data.name}</span>
          <span aria-hidden="true">·</span>
          <span className="mono">{data.id}</span>
          <CopyButton quiet text={data.id} label="Copy account ID" />
        </div>
      </div>
      <div className="drawer-badges">
        {data.suspended ? (
          <Badge
            tone="danger"
            icon={data.suspendedReason === "Deleting" ? "trash" : "pause"}
          >
            {data.suspendedReason === "Deleting" ? "Deleting" : "Suspended"}
          </Badge>
        ) : (
          <Badge tone="success" icon="ok">
            Active
          </Badge>
        )}
        {!data.emailVerified && (
          <Badge tone="info" icon="mail">
            Unverified
          </Badge>
        )}
        {data.entitlements.state === "grace" && (
          <Badge tone="warning" icon="clock">
            Grace period
          </Badge>
        )}
        <PlanPill
          name={data.entitlements.plan.name}
          addons={data.entitlements.addons.map((addon) => addon.name)}
        />
        {data.role !== "user" && <RoleTag role={data.role} />}
        <Badge tone="neutral" icon="shield-check">
          {data.passkeys > 0 && data.twoFactorEnabled
            ? "Passkey and 2FA"
            : data.passkeys > 0
              ? "Passkey"
              : data.twoFactorEnabled
                ? "Two-factor"
                : data.hasPassword
                  ? "Password only"
                  : "No sign-in yet"}
        </Badge>
      </div>
      <div className="drawer-actions">
        {access.can(changeScope(data)) &&
          data.suspendedReason !== "Deleting" && (
            <>
              <ConfirmButton
                kind="secondary"
                icon="logout"
                shortcut="o"
                busy={signingOut}
                title="Also available as POST /api/manage/v1/accounts/{id}/sign-out"
                confirmLabel="Yes, sign out"
                onConfirm={() => {
                  setSigningOut(true);
                  void actions
                    .signOut([data], account.reload)
                    .finally(() => setSigningOut(false));
                }}
              >
                Sign out everywhere
              </ConfirmButton>
              {data.suspended ? (
                <Button
                  size="sm"
                  icon="undo"
                  onClick={() => void reactions.restore(data)}
                >
                  Restore
                </Button>
              ) : (
                <Button
                  kind="danger"
                  size="sm"
                  icon="pause"
                  onClick={() => actions.suspend([data], account.reload)}
                >
                  Suspend
                </Button>
              )}
            </>
          )}
        <span className="end">
          <Menu
            label={`More actions for ${data.email}`}
            items={[
              ...(!data.emailVerified
                ? [
                    locked("accounts:write", "resend verification emails", {
                      label: "Resend verification",
                      icon: "send",
                      onSelect: () => void actions.resendVerification(data),
                    }),
                  ]
                : []),
              locked("entitlements:write", "change plans", {
                label: "Change plan",
                icon: "layers",
                onSelect: () => setSection("plan"),
              }),
              {
                label: "Export metadata",
                icon: "download",
                onSelect: () => void actions.exportMetadata(data),
                hint: "Everything the server knows about this account, without content",
              },
              ...(data.twoFactorEnabled
                ? [
                    locked(changeScope(data), "reset two-factor", {
                      label: "Reset two-factor…",
                      icon: "shield",
                      onSelect: () => actions.resetTwoFactor(data, changed),
                      separatorBefore: true,
                    }),
                  ]
                : []),
              locked(changeScope(data), "delete accounts", {
                label: "Delete account…",
                icon: "trash",
                danger: true,
                separatorBefore: !data.twoFactorEnabled,
                onSelect: () =>
                  actions.remove({
                    ...data,
                    devices: data.devices,
                    storageBytes: data.storageBytes,
                  }),
              }),
            ]}
          />
        </span>
      </div>
      <Tabs<Section>
        label="Account sections"
        idBase="account"
        value={section}
        onChange={setSection}
        tabs={[
          { value: "overview", label: "Overview" },
          { value: "plan", label: "Plan and usage" },
          { value: "devices", label: "Devices", count: data.devices },
          { value: "sessions", label: "Sessions" },
          {
            value: "organizations",
            label: "Organisations",
            count: data.organizations.length || undefined,
          },
          ...(access.can("audit:read")
            ? [{ value: "audit" as const, label: "Audit" }]
            : []),
        ]}
      />
    </>
  ) : (
    <div className="drawer-id">
      <span className="sk c sk-avatar" aria-hidden="true" />
      <span className="sk w-l" aria-hidden="true" />
    </div>
  );

  return (
    <Drawer
      label={data ? `Account ${data.email}` : "Account"}
      type="Account"
      onClose={onClose}
      onPrevious={onPrevious}
      onNext={onNext}
      head={head}
    >
      <div
        id="account-panel"
        role="tabpanel"
        aria-labelledby={`account-tab-${section}`}
        className="drawer-sections"
      >
        {account.error && !data ? (
          <State
            icon="alert"
            bad
            title="Couldn't load this account"
            actions={
              <Button size="sm" icon="retry" onClick={account.reload}>
                Try again
              </Button>
            }
          >
            {account.error}
          </State>
        ) : data ? (
          <>
            {section === "overview" && <AccountOverview account={data} />}
            {section === "plan" && (
              <PlanAndUsage account={data} onChanged={changed} />
            )}
            {section === "devices" && <Devices id={data.id} />}
            {section === "sessions" && <Sessions id={data.id} />}
            {section === "organizations" && <Organizations account={data} />}
            {section === "audit" && <AccountAudit id={data.id} />}
            <Sealed account={data} />
          </>
        ) : null}
      </div>
    </Drawer>
  );
}

/** What the server can't show, and why. Every account drawer ends with it. */
function Sealed({ account }: { account: AccountDetail }) {
  const who = account.name.split(" ")[0] || "This person";
  return (
    <Alert tone="sealed" title={`${who}'s notes are end-to-end encrypted`}>
      This server can't read them, so they never appear here. If {who} loses
      every device and the recovery key, the notes can't be recovered by anyone;
      the account can still be deleted.
    </Alert>
  );
}

/** Profile and sign-in at a glance. */
function AccountOverview({ account }: { account: AccountDetail }) {
  const methods = [
    account.passkeys > 0 && plural(account.passkeys, "passkey"),
    account.hasPassword && "email and password",
  ].filter(Boolean);
  return (
    <>
      <DrawerSection title="Profile">
        <KeyValues
          items={[
            [
              "Email",
              <>
                {account.email}{" "}
                {account.emailVerified ? (
                  <Badge tone="success" icon="check" inline>
                    Verified
                  </Badge>
                ) : (
                  <Badge tone="info" icon="mail" inline>
                    Unverified
                  </Badge>
                )}
              </>,
            ],
            ["Name", account.name || "—"],
            [
              "Created",
              <span title={timestamp(account.createdAt)}>
                {date(account.createdAt)}
              </span>,
            ],
            [
              "Sign-in",
              methods.length
                ? methods.join(", ").replace(/^./, (c) => c.toUpperCase())
                : "No sign-in yet",
            ],
            [
              "Two-factor",
              account.twoFactorEnabled ? "Authenticator app" : "Off",
            ],
            ...(account.passkeys > 0
              ? [
                  [
                    "Unlock with a passkey",
                    account.passkeyUnlocks > 0
                      ? `${number(account.passkeyUnlocks)} of ${plural(account.passkeys, "passkey")}`
                      : "Off",
                  ] as [string, string],
                ]
              : []),
            ["Devices", number(account.devices)],
            ["Sessions", number(account.sessions)],
            ["Storage", bytes(account.storageBytes)],
            ...(account.suspended && account.suspendedReason
              ? [
                  ["Suspended because", account.suspendedReason] as [
                    string,
                    string,
                  ],
                ]
              : []),
          ]}
        />
      </DrawerSection>
    </>
  );
}

/** Usage this month against the plan's limits, and the plans granted. */
function PlanAndUsage({
  account,
  onChanged,
}: {
  account: AccountDetail;
  onChanged(): void;
}) {
  const { access } = useAdmin();
  const toast = useToast();
  const usage = useLoad(
    () =>
      access.can("usage:read")
        ? api.get<AccountUsage>(`/accounts/${account.id}/usage`)
        : Promise.resolve(null),
    [account.id],
  );
  const grants = useLoad(
    () =>
      access.can("entitlements:read")
        ? api.get<{ entitlements: Entitlement[] }>(
            withQuery("/entitlements", {
              subjectType: "user",
              subjectId: account.id,
            }),
          )
        : Promise.resolve(null),
    [account.id],
  );
  const plans = useLoad(
    () =>
      access.can("plans:read")
        ? api.get<{ plans: Plan[] }>("/plans")
        : Promise.resolve(null),
    [],
  );
  const [planId, setPlanId] = useState("");
  const [validUntil, setValidUntil] = useState("");
  const [busy, setBusy] = useState(false);
  const quotas = account.entitlements.quotas;

  const meters: Array<{
    label: string;
    used: number;
    limit?: number;
    format(value: number): string;
  }> = [
    {
      label: "Storage",
      used: account.storageBytes,
      limit: quotas.storageBytes,
      format: bytes,
    },
    ...(usage.data
      ? [
          {
            label: "Cloud transcription",
            used: usage.data.transcriptionSeconds,
            limit: quotas.transcriptionSecondsPerMonth,
            format: hours,
          },
          {
            label: "AI credits",
            used: usage.data.aiCredits,
            limit: quotas.aiCreditsPerMonth,
            format: number,
          },
        ]
      : []),
  ];
  const planName = (id: string) =>
    plans.data?.plans.find((plan) => plan.id === id)?.name ?? id;

  const grant = async () => {
    setBusy(true);
    try {
      await api.put("/entitlements", {
        subjectType: "user",
        subjectId: account.id,
        planId,
        validUntil: validUntil
          ? new Date(`${validUntil}T23:59:59Z`).toISOString()
          : null,
      });
      toast({
        title: `Gave ${account.email} ${planName(planId)}.`,
        detail: "Their devices update within seconds.",
      });
      setPlanId("");
      setValidUntil("");
      grants.reload();
      onChanged();
    } catch (error) {
      toast({
        title: "Couldn't change the plan",
        detail: error instanceof Error ? error.message : undefined,
        tone: "danger",
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <DrawerSection
        title="Usage this period"
        end={
          usage.data
            ? `${date(usage.data.period.start)} – ${date(new Date(new Date(usage.data.period.end).getTime() - 1))}`
            : undefined
        }
      >
        {meters.map((meter) => {
          const percent = meter.limit ? (meter.used / meter.limit) * 100 : 0;
          return (
            <div className="usage-row" key={meter.label}>
              <span>{meter.label}</span>
              <span>
                <b>{meter.format(meter.used)}</b>{" "}
                <span className="of">
                  {meter.limit !== undefined
                    ? `of ${meter.format(meter.limit)}`
                    : "no limit"}
                </span>
              </span>
              {meter.limit !== undefined && (
                <Meter
                  percent={percent}
                  warn={percent >= 80}
                  label={`${meter.label} ${Math.round(percent)}% used`}
                />
              )}
            </div>
          );
        })}
      </DrawerSection>
      <DrawerSection
        title="Plans"
        end={
          account.entitlements.validUntil
            ? `Until ${date(account.entitlements.validUntil)}`
            : undefined
        }
      >
        {grants.data && grants.data.entitlements.length === 0 && (
          <p className="quiet-note">
            No plan granted, so this account has the default plan,{" "}
            {account.entitlements.plan.name}.
          </p>
        )}
        <ul className="devlist">
          {grants.data?.entitlements.map((entitlement) => (
            <li key={entitlement.id}>
              <Icon name="layers" />
              <div>
                <div className="n">{planName(entitlement.planId)}</div>
                <div className="m">
                  {entitlement.validUntil
                    ? `Until ${date(entitlement.validUntil)}`
                    : "No end date"}{" "}
                  · set by{" "}
                  {entitlement.source.startsWith("service:")
                    ? "a service"
                    : "an admin"}
                </div>
              </div>
              {access.can("entitlements:write") && (
                <button
                  type="button"
                  className="iconbtn"
                  aria-label={`Remove ${planName(entitlement.planId)}`}
                  title={`Remove ${planName(entitlement.planId)}`}
                  onClick={() =>
                    void api
                      .delete(`/entitlements/${entitlement.id}`)
                      .then(() => {
                        toast({
                          title: `Removed ${planName(entitlement.planId)} from ${account.email}.`,
                        });
                        grants.reload();
                        onChanged();
                      })
                  }
                >
                  <Icon name="x" />
                </button>
              )}
            </li>
          ))}
        </ul>
        {access.can("entitlements:write") && plans.data && (
          <form
            className="inline-form"
            onSubmit={(event) => {
              event.preventDefault();
              void grant();
            }}
          >
            <FieldGroup label="Give a plan or add-on">
              {({ id }) => (
                <SelectField
                  id={id}
                  value={planId}
                  onChange={(event) => setPlanId(event.target.value)}
                  options={[
                    { value: "", label: "Choose a plan" },
                    ...plans
                      .data!.plans.filter((plan) => !plan.archivedAt)
                      .map((plan) => ({
                        value: plan.id,
                        label: plan.addon ? `${plan.name} (add-on)` : plan.name,
                      })),
                  ]}
                />
              )}
            </FieldGroup>
            <FieldGroup label="Until" help="Leave empty for no end date.">
              {({ id, describedBy }) => (
                <TextField
                  id={id}
                  type="date"
                  aria-describedby={describedBy}
                  value={validUntil}
                  onChange={(event) => setValidUntil(event.target.value)}
                />
              )}
            </FieldGroup>
            <Button
              type="submit"
              kind="primary"
              size="sm"
              busy={busy}
              busyLabel="Saving"
              disabled={!planId}
            >
              Give plan
            </Button>
          </form>
        )}
      </DrawerSection>
    </>
  );
}

/** The account's devices: names and when they were last seen, never their keys. */
function Devices({ id }: { id: string }) {
  const devices = useLoad(
    () => api.get<{ devices: Device[] }>(`/accounts/${id}/devices`),
    [id],
  );
  const icon = (platform: string): IconName =>
    /ios|android|phone/i.test(platform)
      ? "phone"
      : /web/i.test(platform)
        ? "globe"
        : "laptop";
  return (
    <DrawerSection
      title="Devices"
      end={
        devices.data ? `${devices.data.devices.length} with keys` : undefined
      }
    >
      {devices.error && <p className="help help-error">{devices.error}</p>}
      {devices.data?.devices.length === 0 && (
        <p className="quiet-note">
          No devices yet. A device appears once someone signs in from the app
          and sets up encryption.
        </p>
      )}
      <ul className="devlist">
        {devices.data?.devices.map((device) => (
          <li key={device.id}>
            <Icon name={icon(device.platform)} />
            <div>
              <div className="n">{device.name}</div>
              <div className="m">
                {device.platform} · last seen{" "}
                <span title={timestamp(device.lastSeenAt)}>
                  {ago(device.lastSeenAt).toLowerCase()}
                </span>{" "}
                · added {date(device.createdAt)}
              </div>
            </div>
            <span />
          </li>
        ))}
      </ul>
    </DrawerSection>
  );
}

/** The account's sessions: when, where from and with what. Never their tokens. */
function Sessions({ id }: { id: string }) {
  const sessions = useLoad(
    () => api.get<{ sessions: SessionRow[] }>(`/accounts/${id}/sessions`),
    [id],
  );
  return (
    <DrawerSection
      title="Sessions"
      end={
        sessions.data
          ? plural(sessions.data.sessions.length, "session")
          : undefined
      }
    >
      {sessions.data?.sessions.length === 0 && (
        <p className="quiet-note">Signed out everywhere.</p>
      )}
      <ul className="devlist">
        {sessions.data?.sessions.map((session) => (
          <li key={session.id}>
            <Icon name="globe" />
            <div>
              <div className="n">{describeAgent(session.userAgent)}</div>
              <div className="m">
                <span className="mono">
                  {session.ipAddress ?? "Address not recorded"}
                </span>{" "}
                · active{" "}
                <span title={timestamp(session.updatedAt)}>
                  {ago(session.updatedAt).toLowerCase()}
                </span>{" "}
                · started {date(session.createdAt)}
              </div>
            </div>
            <span />
          </li>
        ))}
      </ul>
    </DrawerSection>
  );
}

/** A short name for a browser or app from its user agent. */
function describeAgent(agent: string | null): string {
  if (!agent) return "Unknown app";
  if (/cilica/i.test(agent)) return "Cilica app";
  const browser = /Edg\//.test(agent)
    ? "Edge"
    : /Firefox\//.test(agent)
      ? "Firefox"
      : /Chrome\//.test(agent)
        ? "Chrome"
        : /Safari\//.test(agent)
          ? "Safari"
          : "A browser";
  const system = /Mac OS X/.test(agent)
    ? "macOS"
    : /Windows/.test(agent)
      ? "Windows"
      : /iPhone|iPad/.test(agent)
        ? "iOS"
        : /Android/.test(agent)
          ? "Android"
          : /Linux/.test(agent)
            ? "Linux"
            : null;
  return system ? `${browser} on ${system}` : browser;
}

/** The organisations the account belongs to. */
function Organizations({ account }: { account: AccountDetail }) {
  const { access } = useAdmin();
  return (
    <DrawerSection title="Organisations">
      {account.organizations.length === 0 && (
        <p className="quiet-note">Not a member of any organisation.</p>
      )}
      <ul className="devlist">
        {account.organizations.map((org) => (
          <li key={org.id}>
            <Icon name="org" />
            <div>
              <div className="n">
                {access.opens("organizations") ? (
                  <a
                    href={`/admin/organisations/${org.id}`}
                    onClick={followLink}
                  >
                    {org.name}
                  </a>
                ) : (
                  org.name
                )}
              </div>
              <div className="m">
                {org.role.charAt(0).toUpperCase() + org.role.slice(1)}
              </div>
            </div>
            <span />
          </li>
        ))}
      </ul>
    </DrawerSection>
  );
}

/** The account's audit history. */
function AccountAudit({ id }: { id: string }) {
  const log = useLoad(
    () =>
      api.get<AuditPage>(
        withQuery("/audit", { targetType: "user", targetId: id, limit: 50 }),
      ),
    [id],
  );
  return (
    <DrawerSection
      title="Audit"
      end={
        <a href={`/admin/activity?object=${id}`} onClick={followLink}>
          Open in the audit log
        </a>
      }
    >
      {log.data && (
        <div className="drawer-audit">
          <AuditList data={log.data} />
        </div>
      )}
      {log.error && <p className="help help-error">{log.error}</p>}
    </DrawerSection>
  );
}
