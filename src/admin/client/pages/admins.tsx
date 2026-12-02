/**
 * Team and roles: who can do what. Owners give and take roles; every change asks for identity
 * and ends the person's sessions so it applies at once.
 */
import { type ReactNode, useState } from "react";
import { ADMIN_ROLES, type AdminRole } from "../../../auth/roles.ts";
import { ROLE_SCOPES } from "../../../manage/scopes.ts";
import { ROLE_NAMES } from "../../access.ts";
import { ApiError, api, withQuery } from "../api.ts";
import { initials } from "../format.ts";
import { useLoad } from "../hooks.ts";
import { ConfirmDialog } from "../identity.tsx";
import { followLink } from "../../../web/client/router.ts";
import { useAdmin } from "../session.tsx";
import {
  Badge,
  Button,
  FieldGroup,
  RoleTag,
  SelectField,
  State,
  TextField,
} from "../ui/controls.tsx";
import { Panel } from "../ui/layout.tsx";
import { Menu, Presence, useToast } from "../ui/overlays.tsx";
import { type Column, DataTable } from "../ui/table.tsx";
import { FormDialog } from "./common.tsx";
import type { AccountRow, AdminRow } from "./types.ts";

/** What each role is for, in a sentence. */
const ROLE_SUMMARIES: Record<AdminRole, string> = {
  owner: "Everything, including adding and removing other admins.",
  admin: "Everything except managing admins.",
  support:
    "Reads accounts, organisations, usage, jobs, settings and the audit log. Can't change anything.",
  billing:
    "Changes plans and entitlements, and reads accounts, organisations and usage. Nothing else.",
};

/** Team and roles, a section of Settings: give and take admin roles. */
export function TeamSection() {
  const { me } = useAdmin();
  const toast = useToast();
  const admins = useLoad(() => api.get<{ admins: AdminRow[] }>("/admins"), []);
  const [dialog, setDialog] = useState<ReactNode>(null);
  const close = () => setDialog(null);

  const setRole = (
    person: { id: string; email: string; role: string | null },
    role: AdminRole | "user",
  ) =>
    setDialog(
      <ConfirmDialog
        title={
          role === "user"
            ? `Remove ${person.email} as an admin?`
            : `Make ${person.email} ${ROLE_NAMES[role].toLowerCase() === "admin" ? "an admin" : `${ROLE_NAMES[role].toLowerCase()}`}?`
        }
        body={
          role === "user"
            ? "They keep their account but lose access to the dashboard. Their sessions end now."
            : `${ROLE_SUMMARIES[role]} Their sessions end now so the change applies at once.`
        }
        typed={person.email}
        typedLabel="Type their email to confirm"
        confirmLabel={
          role === "user" ? "Confirm and remove" : "Confirm and change role"
        }
        busyLabel="Saving"
        onClose={close}
        onConfirm={async () => {
          await api.put(`/admins/${person.id}/role`, { role });
          toast({
            title:
              role === "user"
                ? `Removed ${person.email} as an admin.`
                : `${person.email} is now ${ROLE_NAMES[role]}.`,
          });
          admins.reload();
        }}
      />,
    );

  const columns: Column<AdminRow>[] = [
    {
      key: "who",
      header: "Admin",
      priority: 1,
      render: (row) => (
        <div className="who">
          <span className="avatar" aria-hidden="true">
            {initials(row.name || row.email)}
          </span>
          <a
            className="em"
            href={`/admin/accounts/${row.id}`}
            onClick={followLink}
          >
            {row.email}
          </a>
          {row.id === me.id && <Badge tone="neutral">You</Badge>}
        </div>
      ),
    },
    {
      key: "role",
      header: "Role",
      priority: 1,
      render: (row) => (row.role ? <RoleTag role={row.role} /> : null),
    },
    {
      key: "twofactor",
      header: "Two-factor",
      priority: 2,
      secondary: true,
      render: (row) => (row.twoFactorEnabled ? "On" : "Off"),
    },
  ];

  return (
    <>
      <div className="tab-head">
        <p>
          Admins sign in with a passkey or two-factor, and dashboard sign-ins
          last 12 hours.
        </p>
        <Button
          kind="primary"
          icon="plus"
          onClick={() =>
            setDialog(
              <AddAdminDialog
                onClose={close}
                onPicked={(person, role) => setRole(person, role)}
              />,
            )
          }
        >
          Add an admin
        </Button>
      </div>
      <div className="grid">
        <Panel span={12} flush label="Admins">
          {admins.error && !admins.data ? (
            <State
              icon="alert"
              bad
              title="Couldn't load admins"
              actions={
                <Button size="sm" icon="retry" onClick={admins.reload}>
                  Try again
                </Button>
              }
            >
              {admins.error}
            </State>
          ) : (
            <DataTable
              label="Admins"
              columns={columns}
              rows={admins.data?.admins ?? []}
              rowKey={(row) => row.id}
              rowLabel={(row) => row.email}
              loading={admins.loading}
              actions={(row) => (
                <Menu
                  label={`Actions for ${row.email}`}
                  items={[
                    ...ADMIN_ROLES.filter((role) => role !== row.role).map(
                      (role) => ({
                        label: `Make ${ROLE_NAMES[role]}`,
                        icon: "shield" as const,
                        onSelect: () => setRole(row, role),
                      }),
                    ),
                    {
                      label: "Remove as admin…",
                      icon: "trash",
                      danger: true,
                      separatorBefore: true,
                      onSelect: () => setRole(row, "user"),
                    },
                  ]}
                />
              )}
            />
          )}
        </Panel>
        <Panel span={12} title="What each role can do" flush>
          <ul className="attn">
            {ADMIN_ROLES.map((role) => (
              <li key={role}>
                <RoleTag role={role} />
                <div>
                  <div className="d">{ROLE_SUMMARIES[role]}</div>
                  <div className="meta-scopes mono">
                    {ROLE_SCOPES[role].join(" · ")}
                  </div>
                </div>
                <span />
              </li>
            ))}
          </ul>
        </Panel>
      </div>
      <Presence>{dialog}</Presence>
    </>
  );
}

/** Picks an existing account by email and a role; the next dialog confirms it's you. */
function AddAdminDialog({
  onClose,
  onPicked,
}: {
  onClose(): void;
  onPicked(person: AccountRow, role: AdminRole): void;
}) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<AdminRole>("support");
  return (
    <FormDialog
      title="Add an admin"
      submitLabel="Continue"
      busyLabel="Finding the account"
      disabled={!email.includes("@")}
      closeOnSuccess={false}
      onClose={onClose}
      onSubmit={async () => {
        const found = await api.get<{ accounts: AccountRow[] }>(
          withQuery("/accounts", { search: email.trim(), limit: 5 }),
        );
        const person = found.accounts.find(
          (a) => a.email.toLowerCase() === email.trim().toLowerCase(),
        );
        if (!person)
          throw new ApiError(
            `There's no account for ${email.trim()}. Create the account first, then give it a role.`,
            400,
            "invalid",
          );
        onPicked(person, role);
      }}
    >
      <FieldGroup
        label="Email"
        help="They must already have an account. They'll set up a passkey or two-factor when they first open the dashboard."
      >
        {({ id, describedBy }) => (
          <TextField
            id={id}
            type="email"
            autoFocus
            aria-describedby={describedBy}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        )}
      </FieldGroup>
      <FieldGroup label="Role" help={ROLE_SUMMARIES[role]}>
        {({ id, describedBy }) => (
          <SelectField
            id={id}
            aria-describedby={describedBy}
            value={role}
            onChange={(event) => setRole(event.target.value as AdminRole)}
            options={ADMIN_ROLES.map((r) => ({
              value: r,
              label: ROLE_NAMES[r],
            }))}
          />
        )}
      </FieldGroup>
    </FormDialog>
  );
}
