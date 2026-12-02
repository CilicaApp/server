/**
 * Organisations: teams with their members, roles, seats and plan.
 */
import { type ReactNode, useEffect, useState } from "react";
import { ApiError, api, withQuery } from "../api.ts";
import { date, initials, plural, timestamp } from "../format.ts";
import { useLoad } from "../hooks.ts";
import { ConfirmDialog } from "../identity.tsx";
import { navigate } from "../../../web/client/router.ts";
import { useAdmin } from "../session.tsx";
import { useCrumb } from "../shell.tsx";
import {
  Badge,
  Button,
  ConfirmButton,
  CopyButton,
  FieldGroup,
  PlanPill,
  SelectField,
  State,
  TextField,
} from "../ui/controls.tsx";
import { DrawerSection, KeyValues, PageHeader, Panel } from "../ui/layout.tsx";
import {
  CardStack,
  Drawer,
  Menu,
  Presence,
  useToast,
} from "../ui/overlays.tsx";
import { type Column, DataTable, TableFooter } from "../ui/table.tsx";
import { PersonCard } from "./accounts.tsx";
import { FormDialog, useLockedItem } from "./common.tsx";
import type {
  AccountRow,
  OrganizationDetail,
  OrganizationRow,
} from "./types.ts";

/** The organisations page. */
export function OrganizationsPage({ openId }: { openId: string | null }) {
  const { access } = useAdmin();
  const [cursors, setCursors] = useState<string[]>([]);
  const [dialog, setDialog] = useState<ReactNode>(null);
  // A member opened from the organisation's card, stacked on top of it
  const [member, setMember] = useState<{ id: string; email: string } | null>(
    null,
  );
  useEffect(() => setMember(null), [openId]);
  const before = cursors[cursors.length - 1];
  const list = useLoad(
    () =>
      api.get<{ organizations: OrganizationRow[]; next: string | null }>(
        withQuery("/organizations", { before, limit: 50 }),
      ),
    [before],
  );
  const rows = list.data?.organizations ?? [];
  const open = (id: string | null) =>
    navigate(id ? `/admin/organisations/${id}` : "/admin/organisations");
  const index = rows.findIndex((row) => row.id === openId);

  const columns: Column<OrganizationRow>[] = [
    {
      key: "name",
      header: "Organisation",
      priority: 1,
      render: (row) => (
        <div className="who">
          <span className="avatar avatar-svc" aria-hidden="true">
            {initials(row.name)}
          </span>
          <span className="em">{row.name}</span>
        </div>
      ),
    },
    {
      key: "slug",
      header: "Slug",
      priority: 2,
      render: (row) => <span className="mono">{row.slug}</span>,
    },
    {
      key: "id",
      header: "ID",
      priority: 3,
      secondary: true,
      render: (row) => <span className="mono">{row.id}</span>,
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

  return (
    <div className="workspace">
      <div className="page page-wide">
        <PageHeader
          title="Organisations"
          sub="Teams, their members and seats. Give one a plan from its drawer."
          actions={
            access.can("organizations:write") && (
              <Button
                kind="primary"
                icon="plus"
                onClick={() =>
                  setDialog(
                    <CreateOrganizationDialog
                      onClose={() => setDialog(null)}
                      onCreated={(id) => {
                        list.reload();
                        open(id);
                      }}
                    />,
                  )
                }
              >
                Create organisation
              </Button>
            )
          }
        />
        <Panel flush label="Organisations">
          {list.error && !list.data ? (
            <State
              icon="alert"
              bad
              title="Couldn't load organisations"
              actions={
                <Button size="sm" icon="retry" onClick={list.reload}>
                  Try again
                </Button>
              }
            >
              {list.error}
            </State>
          ) : (
            <DataTable
              label="Organisations"
              columns={columns}
              rows={rows}
              rowKey={(row) => row.id}
              rowLabel={(row) => row.name}
              openKey={openId}
              onOpen={(row) => open(row.id)}
              loading={list.loading}
              empty={
                <State icon="org" title="No organisations yet">
                  Organisations group people on a team plan with shared seats. A
                  billing service usually creates them through the management
                  API.
                </State>
              }
            />
          )}
          <TableFooter
            summary="50 per page"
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
      </div>
      <Presence>
        {openId && (
          <CardStack
            onKeep={(count) => count < 2 && setMember(null)}
            cards={[
              {
                key: openId,
                title:
                  rows.find((row) => row.id === openId)?.name ?? "Organisation",
                node: (
                  <OrganizationDrawer
                    key={openId}
                    id={openId}
                    onOpenMember={setMember}
                    onClose={() => open(null)}
                    onPrevious={
                      index > 0 ? () => open(rows[index - 1]!.id) : undefined
                    }
                    onNext={
                      index >= 0 && index < rows.length - 1
                        ? () => open(rows[index + 1]!.id)
                        : undefined
                    }
                    onDeleted={() => {
                      open(null);
                      list.reload();
                    }}
                    setDialog={setDialog}
                  />
                ),
              },
              ...(member
                ? [
                    {
                      key: `member-${member.id}`,
                      title: member.email,
                      node: (
                        <PersonCard
                          id={member.id}
                          onClose={() => setMember(null)}
                        />
                      ),
                    },
                  ]
                : []),
            ]}
          />
        )}
      </Presence>
      <Presence>{dialog}</Presence>
    </div>
  );
}

/** Finds an account by email, for adding owners and members. */
async function findAccount(email: string): Promise<AccountRow> {
  const found = await api.get<{ accounts: AccountRow[] }>(
    withQuery("/accounts", { search: email.trim(), limit: 5 }),
  );
  const match = found.accounts.find(
    (account) => account.email.toLowerCase() === email.trim().toLowerCase(),
  );
  if (!match)
    throw new ApiError(
      `There's no account for ${email.trim()}. Check the spelling, or create the account first.`,
      400,
      "invalid",
    );
  return match;
}

/** Creates an organisation with its first owner. */
function CreateOrganizationDialog({
  onClose,
  onCreated,
}: {
  onClose(): void;
  onCreated(id: string): void;
}) {
  const toast = useToast();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [owner, setOwner] = useState("");
  const slugValid = /^[a-z0-9][a-z0-9-]{1,60}$/.test(slug);
  return (
    <FormDialog
      title="Create an organisation"
      intro="Give it a plan from its drawer once it exists."
      submitLabel="Create organisation"
      busyLabel="Creating"
      disabled={!name.trim() || !slugValid || !owner.includes("@")}
      onClose={onClose}
      onSubmit={async () => {
        const account = await findAccount(owner);
        const created = await api.post<{ id: string }>("/organizations", {
          name: name.trim(),
          slug,
          ownerId: account.id,
        });
        toast({ title: `Created ${name.trim()}.` });
        onCreated(created.id);
      }}
    >
      <FieldGroup label="Name">
        {({ id }) => (
          <TextField
            id={id}
            autoFocus
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              setSlug(
                event.target.value
                  .toLowerCase()
                  .replace(/[^a-z0-9]+/g, "-")
                  .replace(/^-+|-+$/g, "")
                  .slice(0, 60),
              );
            }}
          />
        )}
      </FieldGroup>
      <FieldGroup
        label="Slug"
        help="Lowercase letters, numbers and hyphens."
        error={
          slug && !slugValid
            ? `"${slug}" isn't a valid slug. Use lowercase letters, numbers and hyphens.`
            : null
        }
      >
        {({ id, describedBy, invalid }) => (
          <TextField
            id={id}
            mono
            invalid={invalid}
            aria-describedby={describedBy}
            value={slug}
            onChange={(event) => setSlug(event.target.value)}
          />
        )}
      </FieldGroup>
      <FieldGroup
        label="Owner's email"
        help="They must already have an account."
      >
        {({ id, describedBy }) => (
          <TextField
            id={id}
            type="email"
            aria-describedby={describedBy}
            value={owner}
            onChange={(event) => setOwner(event.target.value)}
          />
        )}
      </FieldGroup>
    </FormDialog>
  );
}

/** One organisation: members, seats and plan. */
function OrganizationDrawer({
  id,
  onOpenMember,
  onClose,
  onPrevious,
  onNext,
  onDeleted,
  setDialog,
}: {
  id: string;
  /** Opens a member's card on top of this one. */
  onOpenMember(member: { id: string; email: string }): void;
  onClose(): void;
  onPrevious?: () => void;
  onNext?: () => void;
  onDeleted(): void;
  setDialog(dialog: ReactNode): void;
}) {
  const { access } = useAdmin();
  const toast = useToast();
  const locked = useLockedItem();
  const org = useLoad(
    () => api.get<OrganizationDetail>(`/organizations/${id}`),
    [id],
  );
  useCrumb(org.data?.name);
  const data = org.data;
  const close = () => setDialog(null);
  const seats = data?.entitlements.quotas.seats;

  const addMember = () =>
    setDialog(
      <AddMemberDialog orgId={id} onClose={close} onAdded={org.reload} />,
    );
  const remove = () =>
    data &&
    setDialog(
      <ConfirmDialog
        title={`Delete ${data.name}?`}
        body="The organisation and its plan go now. Members keep their accounts and their own plans. This can't be undone."
        consequences={[
          `${plural(data.members.length, "member")} ${data.members.length === 1 ? "loses" : "lose"} the organisation's plan`,
        ]}
        typed={data.name}
        typedLabel="Type the organisation's name to confirm"
        confirmLabel="Confirm and delete"
        busyLabel="Deleting"
        onClose={close}
        onConfirm={async () => {
          await api.delete(`/organizations/${id}`);
          toast({ title: `Deleted ${data.name}.` });
          onDeleted();
        }}
      />,
    );

  const head = data ? (
    <>
      <div className="drawer-id">
        <span className="avatar avatar-lg avatar-svc" aria-hidden="true">
          {initials(data.name)}
        </span>
        <h2>{data.name}</h2>
        <div className="sub">
          <span className="mono">{data.slug}</span>
          <span aria-hidden="true">·</span>
          <span className="mono">{data.id}</span>
          <CopyButton quiet text={data.id} label="Copy organisation ID" />
        </div>
      </div>
      <div className="drawer-badges">
        <PlanPill
          name={data.entitlements.plan.name}
          addons={data.entitlements.addons.map((addon) => addon.name)}
        />
        {data.entitlements.state === "grace" && (
          <Badge tone="warning" icon="clock">
            Grace period
          </Badge>
        )}
        <Badge tone="neutral" icon="users">
          {seats
            ? `${data.members.length} of ${seats} seats`
            : plural(data.members.length, "member")}
        </Badge>
      </div>
      <div className="drawer-actions">
        {access.can("organizations:write") && (
          <Button size="sm" icon="plus" onClick={addMember}>
            Add member
          </Button>
        )}
        <span className="end">
          <Menu
            label={`More actions for ${data.name}`}
            items={[
              ...(access.opens("activity")
                ? [
                    {
                      label: "Open in the audit log",
                      icon: "scroll" as const,
                      onSelect: () =>
                        navigate(`/admin/activity?object=${data.id}`),
                    },
                  ]
                : []),
              locked("organizations:write", "delete organisations", {
                label: "Delete organisation…",
                icon: "trash",
                danger: true,
                separatorBefore: true,
                onSelect: remove,
              }),
            ]}
          />
        </span>
      </div>
    </>
  ) : null;

  return (
    <Drawer
      label={data ? `Organisation ${data.name}` : "Organisation"}
      type="Organisation"
      onClose={onClose}
      onPrevious={onPrevious}
      onNext={onNext}
      head={head}
    >
      {org.error && !data && (
        <State icon="alert" bad title="Couldn't load this organisation">
          {org.error}
        </State>
      )}
      {data && (
        <>
          <DrawerSection
            title="Members"
            end={seats ? `${data.members.length} of ${seats} seats` : undefined}
          >
            {data.members.length === 0 && (
              <p className="quiet-note">No members.</p>
            )}
            <ul className="devlist">
              {data.members.map((member) => (
                <li key={member.id}>
                  <span className="avatar" aria-hidden="true">
                    {initials(member.name || member.email)}
                  </span>
                  <div>
                    <div className="n">
                      <a
                        href={`/admin/people/${member.userId}`}
                        onClick={(event) => {
                          if (event.metaKey || event.ctrlKey) return;
                          event.preventDefault();
                          onOpenMember({
                            id: member.userId,
                            email: member.email,
                          });
                        }}
                      >
                        {member.email}
                      </a>
                    </div>
                    <div className="m">
                      {member.role.charAt(0).toUpperCase() +
                        member.role.slice(1)}{" "}
                      · joined {date(member.createdAt)}
                    </div>
                  </div>
                  {access.can("organizations:write") ? (
                    <ConfirmButton
                      kind="quiet"
                      title={`Remove ${member.email} from ${data.name}`}
                      confirmLabel="Yes, remove"
                      onConfirm={() =>
                        void api
                          .delete(
                            `/organizations/${id}/members/${member.userId}`,
                          )
                          .then(
                            () => {
                              toast({
                                title: `Removed ${member.email} from ${data.name}.`,
                                detail:
                                  "They keep their account and their own plan.",
                              });
                              org.reload();
                            },
                            (error) =>
                              toast({
                                title: `Couldn't remove ${member.email}`,
                                detail: error.message,
                                tone: "danger",
                              }),
                          )
                      }
                    >
                      Remove
                    </ConfirmButton>
                  ) : (
                    <span />
                  )}
                </li>
              ))}
            </ul>
          </DrawerSection>
          <DrawerSection title="Plan">
            <KeyValues
              items={[
                ["Plan", data.entitlements.plan.name],
                [
                  "Add-ons",
                  data.entitlements.addons
                    .map((addon) => addon.name)
                    .join(", ") || "None",
                ],
                [
                  "Valid until",
                  data.entitlements.validUntil
                    ? date(data.entitlements.validUntil)
                    : "No end date",
                ],
                ["Created", date(data.createdAt)],
              ]}
            />
            {access.can("entitlements:write") && (
              <OrganizationPlan orgId={id} onChanged={org.reload} />
            )}
          </DrawerSection>
        </>
      )}
    </Drawer>
  );
}

/** Gives the organisation a plan. */
function OrganizationPlan({
  orgId,
  onChanged,
}: {
  orgId: string;
  onChanged(): void;
}) {
  const toast = useToast();
  const plans = useLoad(
    () =>
      api.get<{
        plans: Array<{
          id: string;
          name: string;
          addon: boolean;
          archivedAt: string | null;
        }>;
      }>("/plans"),
    [],
  );
  const [planId, setPlanId] = useState("");
  const [busy, setBusy] = useState(false);
  if (!plans.data) return null;
  return (
    <form
      className="inline-form"
      onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        try {
          await api.put("/entitlements", {
            subjectType: "organization",
            subjectId: orgId,
            planId,
          });
          toast({
            title: "Changed the organisation's plan.",
            detail: "Members' devices update within seconds.",
          });
          onChanged();
        } catch (error) {
          toast({
            title: "Couldn't change the plan",
            detail: (error as Error).message,
            tone: "danger",
          });
        } finally {
          setBusy(false);
        }
      }}
    >
      <FieldGroup label="Give a plan">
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
      <Button
        type="submit"
        kind="primary"
        size="sm"
        disabled={!planId}
        busy={busy}
        busyLabel="Saving"
      >
        Give plan
      </Button>
    </form>
  );
}

/** Adds someone by email, within the plan's seats. */
function AddMemberDialog({
  orgId,
  onClose,
  onAdded,
}: {
  orgId: string;
  onClose(): void;
  onAdded(): void;
}) {
  const toast = useToast();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("member");
  return (
    <FormDialog
      title="Add a member"
      submitLabel="Add member"
      busyLabel="Adding"
      disabled={!email.includes("@")}
      onClose={onClose}
      onSubmit={async () => {
        const account = await findAccount(email);
        await api.post(`/organizations/${orgId}/members`, {
          userId: account.id,
          role,
        });
        toast({ title: `Added ${account.email}.` });
        onAdded();
      }}
    >
      <FieldGroup label="Email" help="They must already have an account.">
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
      <FieldGroup label="Role">
        {({ id }) => (
          <SelectField
            id={id}
            value={role}
            onChange={(event) => setRole(event.target.value)}
            options={[
              { value: "member", label: "Member" },
              { value: "admin", label: "Admin" },
              { value: "owner", label: "Owner" },
            ]}
          />
        )}
      </FieldGroup>
    </FormDialog>
  );
}
