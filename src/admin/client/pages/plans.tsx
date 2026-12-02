/**
 * Plans: define plans and add-ons with their features and quotas (plan §10). Plans are data;
 * everyone on a plan gets a change at once.
 */
import { type ReactNode, useState } from "react";
import { api } from "../api.ts";
import { bytes, hours, number } from "../format.ts";
import { useLoad } from "../hooks.ts";
import { ConfirmDialog } from "../identity.tsx";
import { useAdmin } from "../session.tsx";
import {
  Badge,
  Button,
  FieldGroup,
  State,
  Switch,
  TextField,
} from "../ui/controls.tsx";
import { PageHeader, Panel } from "../ui/layout.tsx";
import { Menu, Presence, useToast } from "../ui/overlays.tsx";
import { type Column, DataTable } from "../ui/table.tsx";
import { FormDialog, useLockedItem } from "./common.tsx";
import type { FeatureKey, Plan, QuotaKey } from "./types.ts";

/** Feature switches, in the order people think of them. */
const FEATURES: Array<{ key: FeatureKey; label: string }> = [
  { key: "sync", label: "Sync" },
  { key: "backup", label: "Backup" },
  { key: "webEditor", label: "Web editor" },
  { key: "sharing", label: "Sharing" },
  { key: "linkSharing", label: "Sharing by link" },
  { key: "collaboration", label: "Live collaboration" },
  { key: "transcription", label: "Cloud transcription" },
  { key: "ai", label: "AI" },
  { key: "remoteTasks", label: "Remote tasks" },
];

/** Quotas, each entered in a unit people use and stored in the server's. */
const QUOTAS: Array<{
  key: QuotaKey;
  label: string;
  unit: string;
  toServer(value: number): number;
  fromServer(value: number): number;
  show(value: number): string;
}> = [
  {
    key: "storageBytes",
    label: "Storage",
    unit: "GB",
    toServer: (v) => Math.round(v * 1e9),
    fromServer: (v) => v / 1e9,
    show: bytes,
  },
  {
    key: "transcriptionSecondsPerMonth",
    label: "Cloud transcription",
    unit: "hours a month",
    toServer: (v) => Math.round(v * 3600),
    fromServer: (v) => v / 3600,
    show: hours,
  },
  {
    key: "aiCreditsPerMonth",
    label: "AI credits",
    unit: "a month",
    toServer: Math.round,
    fromServer: (v) => v,
    show: number,
  },
  {
    key: "seats",
    label: "Seats",
    unit: "people",
    toServer: Math.round,
    fromServer: (v) => v,
    show: number,
  },
  {
    key: "remoteTasks",
    label: "Remote tasks",
    unit: "tasks",
    toServer: Math.round,
    fromServer: (v) => v,
    show: number,
  },
];

/** The plans page. */
export function PlansPage() {
  const { access } = useAdmin();
  const toast = useToast();
  const locked = useLockedItem();
  const plans = useLoad(() => api.get<{ plans: Plan[] }>("/plans"), []);
  const [dialog, setDialog] = useState<ReactNode>(null);
  const close = () => setDialog(null);

  const edit = (plan: Plan | null) =>
    setDialog(
      <PlanDialog
        plan={plan}
        readOnly={!access.can("plans:write")}
        onClose={close}
        onSaved={plans.reload}
      />,
    );
  const archive = (plan: Plan) =>
    setDialog(
      <ConfirmDialog
        title={`Archive ${plan.name}?`}
        body="Its grants stop counting at once, and those accounts fall back to their other plans or the default. It can't be given again."
        typed={plan.name}
        typedLabel="Type the plan's name to confirm"
        confirmLabel="Confirm and archive"
        busyLabel="Archiving"
        onClose={close}
        onConfirm={async () => {
          await api.post(`/plans/${plan.id}/archive`);
          toast({ title: `Archived ${plan.name}.` });
          plans.reload();
        }}
      />,
    );

  const columns: Column<Plan>[] = [
    {
      key: "name",
      header: "Plan",
      priority: 1,
      render: (plan) => <span className="em-strong">{plan.name}</span>,
    },
    {
      key: "id",
      header: "ID",
      priority: 3,
      secondary: true,
      render: (plan) => <span className="mono">{plan.id}</span>,
    },
    {
      key: "kind",
      header: "Kind",
      priority: 2,
      render: (plan) => (plan.addon ? "Add-on" : "Plan"),
    },
    {
      key: "status",
      header: "Status",
      priority: 1,
      render: (plan) =>
        plan.archivedAt ? (
          <Badge tone="neutral" icon="pause">
            Archived
          </Badge>
        ) : plan.isDefault ? (
          <Badge tone="info" icon="info">
            Default
          </Badge>
        ) : (
          <Badge tone="success" icon="ok">
            Active
          </Badge>
        ),
    },
    {
      key: "features",
      header: "Features",
      priority: 2,
      secondary: true,
      render: (plan) =>
        FEATURES.filter((f) => plan.features[f.key])
          .map((f) => f.label)
          .join(", ") || "None",
    },
    {
      key: "storage",
      header: "Storage",
      priority: 3,
      numeric: true,
      render: (plan) =>
        plan.quotas.storageBytes !== undefined
          ? bytes(plan.quotas.storageBytes)
          : "No limit",
    },
  ];

  return (
    <div className="page">
      <PageHeader
        title="Plans"
        sub="Plans and add-ons define what accounts can use. Changes reach everyone on a plan at once."
        actions={
          access.can("plans:write") && (
            <Button kind="primary" icon="plus" onClick={() => edit(null)}>
              Create plan
            </Button>
          )
        }
      />
      <Panel flush label="Plans">
        {plans.error && !plans.data ? (
          <State
            icon="alert"
            bad
            title="Couldn't load plans"
            actions={
              <Button size="sm" icon="retry" onClick={plans.reload}>
                Try again
              </Button>
            }
          >
            {plans.error}
          </State>
        ) : (
          <DataTable
            label="Plans"
            columns={columns}
            rows={plans.data?.plans ?? []}
            rowKey={(plan) => plan.id}
            rowLabel={(plan) => plan.name}
            onOpen={edit}
            loading={plans.loading}
            actions={(plan) =>
              plan.archivedAt ? null : (
                <Menu
                  label={`Actions for ${plan.name}`}
                  items={[
                    {
                      label: access.can("plans:write") ? "Edit" : "View",
                      icon: "layers",
                      onSelect: () => edit(plan),
                    },
                    ...(!plan.isDefault && !plan.addon
                      ? [
                          locked("plans:write", "change the default plan", {
                            label: "Make default",
                            icon: "check",
                            onSelect: () =>
                              void api
                                .post(`/plans/${plan.id}/default`)
                                .then(() => {
                                  toast({
                                    title: `${plan.name} is now the default plan.`,
                                    detail: "Accounts without a plan get it.",
                                  });
                                  plans.reload();
                                }),
                          }),
                        ]
                      : []),
                    ...(!plan.isDefault
                      ? [
                          locked("plans:write", "archive plans", {
                            label: "Archive plan…",
                            icon: "trash",
                            danger: true,
                            separatorBefore: true,
                            onSelect: () => archive(plan),
                          }),
                        ]
                      : []),
                  ]}
                />
              )
            }
            empty={
              <State icon="layers" title="No plans yet">
                Create a plan to decide what accounts can use.
              </State>
            }
          />
        )}
      </Panel>
      <Presence>{dialog}</Presence>
    </div>
  );
}

/** Creates or edits a plan: name, description, features and quotas. Empty quota means no limit. */
function PlanDialog({
  plan,
  readOnly,
  onClose,
  onSaved,
}: {
  plan: Plan | null;
  readOnly: boolean;
  onClose(): void;
  onSaved(): void;
}) {
  const toast = useToast();
  const [id, setId] = useState(plan?.id ?? "");
  const [name, setName] = useState(plan?.name ?? "");
  const [description, setDescription] = useState(plan?.description ?? "");
  const [addon, setAddon] = useState(plan?.addon ?? false);
  const [features, setFeatures] = useState<
    Partial<Record<FeatureKey, boolean>>
  >(plan?.features ?? {});
  const [quotas, setQuotas] = useState<Record<string, string>>(
    Object.fromEntries(
      QUOTAS.map((q) => [
        q.key,
        plan?.quotas[q.key] !== undefined
          ? String(q.fromServer(plan.quotas[q.key]!))
          : "",
      ]),
    ),
  );
  const invalid = QUOTAS.find(
    (q) => quotas[q.key] !== "" && !(Number(quotas[q.key]) >= 0),
  );
  const idValid = /^[a-z0-9][a-z0-9-]{1,40}$/.test(id);

  const body = () => ({
    name: name.trim(),
    description: description.trim(),
    features,
    quotas: Object.fromEntries(
      QUOTAS.filter((q) => quotas[q.key] !== "").map((q) => [
        q.key,
        q.toServer(Number(quotas[q.key])),
      ]),
    ),
  });

  return (
    <FormDialog
      wide
      title={
        plan ? (readOnly ? plan.name : `Edit ${plan.name}`) : "Create a plan"
      }
      intro={
        plan && !readOnly
          ? "Everyone on this plan gets the change at once."
          : undefined
      }
      submitLabel={plan ? "Save changes" : "Create plan"}
      busyLabel="Saving"
      disabled={readOnly || !name.trim() || (!plan && !idValid) || !!invalid}
      onClose={onClose}
      onSubmit={async () => {
        if (plan) await api.patch(`/plans/${plan.id}`, body());
        else await api.post("/plans", { ...body(), id, addon });
        toast({
          title: plan ? `Saved ${name.trim()}.` : `Created ${name.trim()}.`,
        });
        onSaved();
      }}
    >
      <fieldset className="plain" disabled={readOnly}>
        <div className="stack">
          <FieldGroup label="Name">
            {({ id: fieldId }) => (
              <TextField
                id={fieldId}
                autoFocus
                maxLength={60}
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  if (!plan)
                    setId(
                      event.target.value
                        .toLowerCase()
                        .replace(/[^a-z0-9]+/g, "-")
                        .replace(/^-+|-+$/g, "")
                        .slice(0, 41),
                    );
                }}
              />
            )}
          </FieldGroup>
          {!plan && (
            <FieldGroup
              label="ID"
              help="What services use to give this plan. It can't change later."
              error={
                id && !idValid
                  ? "Use lowercase letters, numbers and hyphens, at least 2 characters."
                  : null
              }
            >
              {({ id: fieldId, describedBy, invalid: bad }) => (
                <TextField
                  id={fieldId}
                  mono
                  invalid={bad}
                  aria-describedby={describedBy}
                  value={id}
                  onChange={(event) => setId(event.target.value)}
                />
              )}
            </FieldGroup>
          )}
          <FieldGroup label="Description">
            {({ id: fieldId }) => (
              <TextField
                id={fieldId}
                maxLength={400}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            )}
          </FieldGroup>
          {!plan && (
            <div className="setrow">
              <div>
                <div className="t" id="plan-addon">
                  Add-on
                </div>
                <div className="d">
                  Stacks on top of a base plan instead of replacing it.
                </div>
              </div>
              <Switch
                checked={addon}
                onChange={setAddon}
                labelledBy="plan-addon"
              />
            </div>
          )}
          <div className="fgroup">
            <span className="lbl">Features</span>
            <div className="checks checks-2">
              {FEATURES.map((feature) => (
                <div className="setrow" key={feature.key}>
                  <div className="t" id={`feature-${feature.key}`}>
                    {feature.label}
                  </div>
                  <Switch
                    checked={features[feature.key] === true}
                    disabled={readOnly}
                    labelledBy={`feature-${feature.key}`}
                    onChange={(on) =>
                      setFeatures({ ...features, [feature.key]: on })
                    }
                  />
                </div>
              ))}
            </div>
          </div>
          <div className="fgroup">
            <span className="lbl">Quotas</span>
            <p className="help">Leave a quota empty for no limit.</p>
            <div className="quota-grid">
              {QUOTAS.map((quota) => (
                <FieldGroup
                  key={quota.key}
                  label={`${quota.label} (${quota.unit})`}
                  error={
                    invalid?.key === quota.key
                      ? "Enter a number, or leave it empty for no limit."
                      : null
                  }
                >
                  {({ id: fieldId, invalid: bad }) => (
                    <TextField
                      id={fieldId}
                      inputMode="decimal"
                      placeholder="No limit"
                      invalid={bad}
                      value={quotas[quota.key]}
                      onChange={(event) =>
                        setQuotas({
                          ...quotas,
                          [quota.key]: event.target.value.trim(),
                        })
                      }
                    />
                  )}
                </FieldGroup>
              ))}
            </div>
          </div>
        </div>
      </fieldset>
    </FormDialog>
  );
}
