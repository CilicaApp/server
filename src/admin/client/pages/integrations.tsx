/**
 * Integrations (plan §14): service accounts and their API keys, shown once when made; webhooks
 * with their delivery log, replay and signing secret rotation.
 */
import { type ReactNode, useEffect, useState } from "react";
import { SCOPES, type Scope } from "../../../manage/scopes.ts";
import { ApiError, api, withQuery } from "../api.ts";
import { ago, date, plural, timestamp } from "../format.ts";
import { useLoad } from "../hooks.ts";
import { ConfirmDialog } from "../identity.tsx";
import { navigate } from "../../../web/client/router.ts";
import { useAdmin } from "../session.tsx";
import { useCrumb } from "../shell.tsx";
import {
  Badge,
  Button,
  Check,
  CopyButton,
  FieldGroup,
  State,
  Switch,
  Tabs,
  TextField,
} from "../ui/controls.tsx";
import { Icon } from "../ui/icons.tsx";
import { DrawerSection, KeyValues, PageHeader, Panel } from "../ui/layout.tsx";
import {
  CardStack,
  Drawer,
  Menu,
  Presence,
  useToast,
} from "../ui/overlays.tsx";
import { type Column, DataTable } from "../ui/table.tsx";
import { FormDialog, KeyShownOnce } from "./common.tsx";
import type { ApiKey, Delivery, ServiceAccount, Webhook } from "./types.ts";

type Tab = "service-accounts" | "webhooks";

/** The integrations page, with a tab for each half. */
export function IntegrationsPage({ params }: { params: URLSearchParams }) {
  const { access } = useAdmin();
  const tabs: Array<{ value: Tab; label: string }> = [
    ...(access.can("service-accounts:manage")
      ? [
          {
            value: "service-accounts" as const,
            label: "Service accounts and API keys",
          },
        ]
      : []),
    ...(access.can("webhooks:manage")
      ? [{ value: "webhooks" as const, label: "Webhooks" }]
      : []),
  ];
  const asked = params.get("tab") as Tab | null;
  const tab = tabs.find((t) => t.value === asked)?.value ?? tabs[0]!.value;
  const webhookId = params.get("webhook");
  return (
    <div className="workspace">
      <div className="page page-wide">
        <PageHeader
          title="Integrations"
          sub="How other services run this server through the management API, and hear what happened through webhooks."
        />
        {tabs.length > 1 && (
          <div className="page-tabs">
            <Tabs<Tab>
              label="Integrations"
              idBase="integrations"
              value={tab}
              onChange={(next) =>
                navigate(`/admin/developers?tab=${next}`, { replace: true })
              }
              tabs={tabs}
            />
          </div>
        )}
        <div
          id="integrations-panel"
          role="tabpanel"
          aria-labelledby={`integrations-tab-${tab}`}
        >
          {tab === "service-accounts" ? (
            <ServiceAccounts />
          ) : (
            <Webhooks openId={webhookId} />
          )}
        </div>
      </div>
    </div>
  );
}

// ---------- Service accounts ---------- //

/** Service accounts, each with its keys. Keys show their prefix only, never more. */
function ServiceAccounts() {
  const toast = useToast();
  const list = useLoad(
    () => api.get<{ serviceAccounts: ServiceAccount[] }>("/service-accounts"),
    [],
  );
  const [dialog, setDialog] = useState<ReactNode>(null);
  const close = () => setDialog(null);

  const create = () =>
    setDialog(
      <CreateServiceAccountDialog onClose={close} onCreated={list.reload} />,
    );
  const makeKey = (account: ServiceAccount) =>
    setDialog(
      <CreateKeyDialog
        account={account}
        onClose={close}
        onCreated={(shown) => {
          list.reload();
          setDialog(shown);
        }}
      />,
    );
  const revoke = (account: ServiceAccount, key: ApiKey) =>
    setDialog(
      <ConfirmDialog
        title={`Revoke the key cilica_${key.prefix}… of ${account.name}?`}
        body="Requests with this key are refused at once. This can't be undone; make a new key if the service still needs one."
        confirmLabel="Confirm and revoke"
        busyLabel="Revoking"
        onClose={close}
        onConfirm={async () => {
          await api.delete(`/api-keys/${key.id}`);
          toast({ title: `Revoked the key cilica_${key.prefix}….` });
          list.reload();
        }}
      />,
    );
  const disable = (account: ServiceAccount) =>
    setDialog(
      <ConfirmDialog
        title={`Disable ${account.name}?`}
        body="Every key it has stops working at once. Its history stays in the audit log."
        consequences={[
          `${plural(account.keys.filter((k) => !k.revokedAt).length, "key")} ${account.keys.filter((k) => !k.revokedAt).length === 1 ? "stops" : "stop"} working`,
        ]}
        typed={account.name}
        typedLabel="Type the service account's name to confirm"
        confirmLabel="Confirm and disable"
        busyLabel="Disabling"
        onClose={close}
        onConfirm={async () => {
          await api.post(`/service-accounts/${account.id}/disable`);
          toast({ title: `Disabled ${account.name}.` });
          list.reload();
        }}
      />,
    );

  const keyColumns = (account: ServiceAccount): Column<ApiKey>[] => [
    {
      key: "key",
      header: "Key",
      priority: 1,
      render: (key) => <span className="mono">cilica_{key.prefix}…</span>,
    },
    {
      key: "status",
      header: "Status",
      priority: 1,
      render: (key) =>
        key.revokedAt ? (
          <Badge tone="neutral" icon="x">
            Revoked
          </Badge>
        ) : key.expiresAt && new Date(key.expiresAt) < new Date() ? (
          <Badge tone="neutral" icon="clock">
            Expired
          </Badge>
        ) : key.expiresAt &&
          new Date(key.expiresAt).getTime() - Date.now() < 14 * 86_400_000 ? (
          <Badge tone="warning" icon="clock">
            Expires {date(key.expiresAt)}
          </Badge>
        ) : (
          <Badge tone="success" icon="ok">
            Active
          </Badge>
        ),
    },
    {
      key: "scopes",
      header: "Scopes",
      priority: 2,
      secondary: true,
      render: (key) => (
        <span title={key.scopes.join(", ")}>
          {plural(key.scopes.length, "scope")}
        </span>
      ),
    },
    {
      key: "signed",
      header: "Signed requests",
      priority: 3,
      secondary: true,
      render: (key) => (key.requireSignature ? "Required" : "Optional"),
    },
    {
      key: "used",
      header: "Last used",
      priority: 1,
      secondary: true,
      render: (key) => (
        <span title={key.lastUsedAt ? timestamp(key.lastUsedAt) : undefined}>
          {ago(key.lastUsedAt)}
        </span>
      ),
    },
  ];

  if (list.error && !list.data)
    return (
      <State
        icon="alert"
        bad
        title="Couldn't load service accounts"
        actions={
          <Button size="sm" icon="retry" onClick={list.reload}>
            Try again
          </Button>
        }
      >
        {list.error}
      </State>
    );
  const accounts = list.data?.serviceAccounts ?? [];
  return (
    <div className="stack-lg">
      <div className="section-actions">
        <Button kind="primary" icon="plus" onClick={create}>
          Create service account
        </Button>
      </div>
      {list.data && accounts.length === 0 && (
        <Panel flush>
          <State
            icon="key"
            title="No service accounts yet"
            actions={
              <Button size="sm" icon="plus" onClick={create}>
                Create service account
              </Button>
            }
          >
            A service account lets another system, such as a billing service,
            use the management API with its own keys and scopes.
          </State>
        </Panel>
      )}
      {accounts.map((account) => (
        <Panel
          key={account.id}
          flush
          title={
            <span className="title-with-badge">
              <span className="avatar avatar-svc" aria-hidden="true">
                {account.name.slice(0, 2).toUpperCase()}
              </span>
              {account.name}
              {account.disabledAt && (
                <Badge tone="neutral" icon="pause">
                  Disabled
                </Badge>
              )}
            </span>
          }
          sub={account.description ?? undefined}
          end={
            !account.disabledAt && (
              <>
                <Button size="sm" icon="key" onClick={() => makeKey(account)}>
                  Make a key
                </Button>
                <Menu
                  label={`More actions for ${account.name}`}
                  items={[
                    {
                      label: "Disable service account…",
                      icon: "pause",
                      danger: true,
                      onSelect: () => disable(account),
                    },
                  ]}
                />
              </>
            )
          }
        >
          <DataTable
            label={`Keys of ${account.name}`}
            density="compact"
            columns={keyColumns(account)}
            rows={account.keys}
            rowKey={(key) => key.id}
            rowLabel={(key) => `cilica_${key.prefix}`}
            actions={(key) =>
              key.revokedAt || account.disabledAt ? null : (
                <Menu
                  label={`Actions for cilica_${key.prefix}`}
                  items={[
                    {
                      label: "Revoke key…",
                      icon: "trash",
                      danger: true,
                      onSelect: () => revoke(account, key),
                    },
                  ]}
                />
              )
            }
            empty={
              <p className="quiet-note table-note">
                No keys yet. Make one to let this service call the API.
              </p>
            }
          />
        </Panel>
      ))}
      <p className="quiet-note">
        To rotate a key without a gap, make a new key, switch the service to it,
        then revoke the old one.
      </p>
      <Presence>{dialog}</Presence>
    </div>
  );
}

/** Creates a service account. */
function CreateServiceAccountDialog({
  onClose,
  onCreated,
}: {
  onClose(): void;
  onCreated(): void;
}) {
  const toast = useToast();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  return (
    <FormDialog
      title="Create a service account"
      intro="Give it keys afterwards, each with only the scopes it needs."
      submitLabel="Create service account"
      busyLabel="Creating"
      disabled={!name.trim()}
      onClose={onClose}
      onSubmit={async () => {
        await api.post("/service-accounts", {
          name: name.trim(),
          description: description.trim() || undefined,
        });
        toast({ title: `Created ${name.trim()}.` });
        onCreated();
      }}
    >
      <FieldGroup label="Name" help="For example, Billing service.">
        {({ id, describedBy }) => (
          <TextField
            id={id}
            autoFocus
            maxLength={80}
            aria-describedby={describedBy}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        )}
      </FieldGroup>
      <FieldGroup label="Description">
        {({ id }) => (
          <TextField
            id={id}
            maxLength={400}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
        )}
      </FieldGroup>
    </FormDialog>
  );
}

/** Makes a key with scopes, an optional address allow-list, signatures and an end date. */
function CreateKeyDialog({
  account,
  onClose,
  onCreated,
}: {
  account: ServiceAccount;
  onClose(): void;
  onCreated(shown: ReactNode): void;
}) {
  const { access } = useAdmin();
  const [scopes, setScopes] = useState<Set<Scope>>(new Set());
  const [ips, setIps] = useState("");
  const [signed, setSigned] = useState(false);
  const [expires, setExpires] = useState("");
  return (
    <ConfirmDialog
      title={`Make a key for ${account.name}`}
      body="The key is shown once, right after this. Give it only the scopes the service needs."
      confirmLabel="Confirm and make key"
      closeOnSuccess={false}
      busyLabel="Making the key"
      onClose={onClose}
      onConfirm={async () => {
        if (scopes.size === 0)
          throw new ApiError("Choose at least one scope.", 400, "invalid");
        const made = await api.post<{
          id: string;
          key: string;
          signingSecret?: string;
        }>(`/service-accounts/${account.id}/keys`, {
          scopes: [...scopes],
          allowedIps: ips.split(/[\s,]+/).filter(Boolean),
          requireSignature: signed,
          expiresAt: expires
            ? new Date(`${expires}T23:59:59Z`).toISOString()
            : undefined,
        });
        onCreated(
          <KeyShownOnce
            title={`Copy the new key for ${account.name}`}
            secrets={[
              { label: "API key", value: made.key },
              ...(made.signingSecret
                ? [{ label: "Signing secret", value: made.signingSecret }]
                : []),
            ]}
            badges={[...scopes].map((scope) => (
              <Badge tone="neutral" key={scope}>
                {scope}
              </Badge>
            ))}
            onDone={() => onCreated(null)}
          />,
        );
      }}
    >
      <div className="fgroup">
        <span className="lbl">Scopes</span>
        <div className="scope-grid">
          {/* A key never gets more than its maker holds; the API refuses the rest */}
          {SCOPES.filter((scope) => access.can(scope)).map((scope) => (
            <label className="scope" key={scope}>
              <Check
                checked={scopes.has(scope)}
                label={scope}
                onChange={(on) =>
                  setScopes((current) => {
                    const next = new Set(current);
                    if (on) next.add(scope);
                    else next.delete(scope);
                    return next;
                  })
                }
              />
              <span className="mono">{scope}</span>
            </label>
          ))}
        </div>
      </div>
      <FieldGroup
        label="Allowed addresses"
        help="IP addresses or ranges, such as 203.0.113.0/24, separated by commas. Leave empty to allow any."
      >
        {({ id, describedBy }) => (
          <TextField
            id={id}
            mono
            aria-describedby={describedBy}
            value={ips}
            onChange={(event) => setIps(event.target.value)}
          />
        )}
      </FieldGroup>
      <div className="setrow">
        <div>
          <div className="t" id="key-signed">
            Require signed requests
          </div>
          <div className="d">
            Each request carries an HMAC with a timestamp, which protects
            against replay and leaked logs.
          </div>
        </div>
        <Switch checked={signed} onChange={setSigned} labelledBy="key-signed" />
      </div>
      <FieldGroup
        label="Expires"
        help="Leave empty for a key that doesn't expire."
      >
        {({ id, describedBy }) => (
          <TextField
            id={id}
            type="date"
            aria-describedby={describedBy}
            value={expires}
            onChange={(event) => setExpires(event.target.value)}
          />
        )}
      </FieldGroup>
    </ConfirmDialog>
  );
}

// ---------- Webhooks ---------- //

/** Webhook endpoints, and one endpoint's delivery log in the drawer. */
function Webhooks({ openId }: { openId: string | null }) {
  // A delivery opened from the webhook's card, stacked on top of it
  const [delivery, setDelivery] = useState<Delivery | null>(null);
  const [replays, setReplays] = useState(0);
  useEffect(() => setDelivery(null), [openId]);
  const list = useLoad(
    () => api.get<{ webhooks: Webhook[]; events: string[] }>("/webhooks"),
    [],
  );
  const [dialog, setDialog] = useState<ReactNode>(null);
  const close = () => setDialog(null);
  const open = (id: string | null) =>
    navigate(withQuery("/admin/developers", { tab: "webhooks", webhook: id }));
  const add = () =>
    setDialog(
      <WebhookDialog
        events={list.data?.events ?? []}
        onClose={close}
        onSaved={(shown) => {
          list.reload();
          setDialog(shown);
        }}
      />,
    );
  const rows = list.data?.webhooks ?? [];
  const columns: Column<Webhook>[] = [
    {
      key: "url",
      header: "Endpoint",
      priority: 1,
      render: (row) => <span className="mono">{row.url}</span>,
    },
    {
      key: "status",
      header: "Status",
      priority: 1,
      render: (row) =>
        row.disabledAt ? (
          <Badge tone="neutral" icon="pause">
            Off
          </Badge>
        ) : (
          <Badge tone="success" icon="ok">
            On
          </Badge>
        ),
    },
    {
      key: "events",
      header: "Events",
      priority: 2,
      secondary: true,
      render: (row) => (
        <span title={row.events.join(", ")}>
          {plural(row.events.length, "event")}
        </span>
      ),
    },
    {
      key: "description",
      header: "Description",
      priority: 3,
      secondary: true,
      render: (row) => row.description || "—",
    },
    {
      key: "created",
      header: "Added",
      priority: 3,
      secondary: true,
      render: (row) => date(row.createdAt),
    },
  ];
  const current = rows.find((row) => row.id === openId);
  return (
    <>
      <div className="section-actions">
        <Button kind="primary" icon="plus" onClick={add}>
          Add a webhook
        </Button>
      </div>
      <Panel flush label="Webhooks">
        {list.error && !list.data ? (
          <State
            icon="alert"
            bad
            title="Couldn't load webhooks"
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
            label="Webhooks"
            columns={columns}
            rows={rows}
            rowKey={(row) => row.id}
            rowLabel={(row) => row.url}
            openKey={openId}
            onOpen={(row) => open(row.id)}
            loading={list.loading}
            empty={
              <State
                icon="send"
                title="No webhooks yet"
                actions={
                  <Button size="sm" icon="plus" onClick={add}>
                    Add a webhook
                  </Button>
                }
              >
                Webhooks tell your other services when accounts, plans or usage
                change, so they don't have to poll.
              </State>
            }
          />
        )}
      </Panel>
      <Presence>
        {openId && current && (
          <CardStack
            onKeep={(count) => count < 2 && setDelivery(null)}
            cards={[
              {
                key: openId,
                title: new URL(current.url).host,
                node: (
                  <WebhookDrawer
                    key={openId}
                    webhook={current}
                    events={list.data?.events ?? []}
                    reloadKey={replays}
                    onOpenDelivery={setDelivery}
                    onClose={() => open(null)}
                    onChanged={list.reload}
                    setDialog={setDialog}
                    onRemoved={() => {
                      open(null);
                      list.reload();
                    }}
                  />
                ),
              },
              ...(delivery
                ? [
                    {
                      key: `delivery-${delivery.id}`,
                      title: delivery.eventType,
                      node: (
                        <DeliveryCard
                          delivery={delivery}
                          host={new URL(current.url).host}
                          onClose={() => setDelivery(null)}
                          onReplayed={() => {
                            setDelivery(null);
                            setReplays((n) => n + 1);
                          }}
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
    </>
  );
}

/** Adds an endpoint (its secret is then shown once) or edits one. */
function WebhookDialog({
  webhook,
  events,
  onClose,
  onSaved,
}: {
  webhook?: Webhook;
  events: string[];
  onClose(): void;
  onSaved(shown: ReactNode): void;
}) {
  const toast = useToast();
  const [url, setUrl] = useState(webhook?.url ?? "");
  const [description, setDescription] = useState(webhook?.description ?? "");
  const [chosen, setChosen] = useState<Set<string>>(
    new Set(webhook?.events ?? []),
  );
  let urlError: string | null = null;
  try {
    if (url) new URL(url);
  } catch {
    urlError = `"${url}" isn't a full address. Use one like https://billing.example.com/webhooks.`;
  }
  return (
    <FormDialog
      wide
      title={webhook ? "Edit the webhook" : "Add a webhook"}
      intro={
        webhook
          ? undefined
          : "Deliveries are signed in the Standard Webhooks format with a secret you'll see once, next."
      }
      submitLabel={webhook ? "Save changes" : "Add webhook"}
      closeOnSuccess={false}
      busyLabel="Saving"
      disabled={!url || !!urlError || chosen.size === 0}
      onClose={onClose}
      onSubmit={async () => {
        const body = {
          url,
          events: [...chosen],
          description: description.trim(),
        };
        if (webhook) {
          await api.patch(`/webhooks/${webhook.id}`, body);
          toast({ title: "Saved the webhook." });
          onSaved(null);
        } else {
          const made = await api.post<{ id: string; secret: string }>(
            "/webhooks",
            body,
          );
          onSaved(
            <KeyShownOnce
              title={`Copy the signing secret for ${new URL(url).host}`}
              secrets={[{ label: "Signing secret", value: made.secret }]}
              onDone={() => onSaved(null)}
            />,
          );
        }
      }}
    >
      <FieldGroup label="Endpoint" error={urlError}>
        {({ id, invalid }) => (
          <TextField
            id={id}
            mono
            autoFocus
            invalid={invalid}
            placeholder="https://billing.example.com/webhooks"
            value={url}
            onChange={(event) => setUrl(event.target.value.trim())}
          />
        )}
      </FieldGroup>
      <FieldGroup label="Description">
        {({ id }) => (
          <TextField
            id={id}
            maxLength={400}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
        )}
      </FieldGroup>
      <div className="fgroup">
        <span className="lbl">Events</span>
        <div className="scope-grid">
          {events.map((event) => (
            <label className="scope" key={event}>
              <Check
                checked={chosen.has(event)}
                label={event}
                onChange={(on) =>
                  setChosen((current) => {
                    const next = new Set(current);
                    if (on) next.add(event);
                    else next.delete(event);
                    return next;
                  })
                }
              />
              <span className="mono">{event}</span>
            </label>
          ))}
        </div>
      </div>
    </FormDialog>
  );
}

/** One endpoint: its settings, the delivery log with replay, and secret rotation. */
function WebhookDrawer({
  webhook,
  events,
  reloadKey,
  onOpenDelivery,
  onClose,
  onChanged,
  onRemoved,
  setDialog,
}: {
  webhook: Webhook;
  events: string[];
  /** Changes when a delivery was replayed elsewhere, so the log reloads. */
  reloadKey: number;
  /** Opens a delivery's card on top of this one. */
  onOpenDelivery(delivery: Delivery): void;
  onClose(): void;
  onChanged(): void;
  onRemoved(): void;
  setDialog(dialog: ReactNode): void;
}) {
  const toast = useToast();
  const host = new URL(webhook.url).host;
  useCrumb(host);
  const deliveries = useLoad(
    () =>
      api.get<{ deliveries: Delivery[] }>(
        `/webhooks/${webhook.id}/deliveries?limit=100`,
      ),
    [webhook.id, reloadKey],
  );
  const close = () => setDialog(null);
  const failed = (deliveries.data?.deliveries ?? []).filter(
    (d) => d.status === "failed",
  );

  const replay = async (list: Delivery[]) => {
    let sent = 0;
    for (const delivery of list) {
      await api.post(`/webhook-deliveries/${delivery.id}/replay`).then(
        () => (sent += 1),
        () => undefined,
      );
    }
    toast({
      title: `Replayed ${plural(sent, "delivery", "deliveries")}.`,
      detail:
        sent < list.length
          ? `${list.length - sent} couldn't be queued.`
          : "They go out within a few seconds.",
    });
    deliveries.reload();
  };
  const toggle = async () => {
    await api.patch(`/webhooks/${webhook.id}`, {
      enabled: !!webhook.disabledAt,
    });
    toast({
      title: webhook.disabledAt
        ? `Turned on deliveries to ${host}.`
        : `Turned off deliveries to ${host}.`,
    });
    onChanged();
  };
  const rotate = () =>
    setDialog(
      <ConfirmDialog
        title={`Rotate the signing secret for ${host}?`}
        body="Deliveries are signed with the new secret at once, so update the receiver straight after. The old secret stops working now."
        confirmLabel="Confirm and rotate"
        closeOnSuccess={false}
        busyLabel="Rotating"
        onClose={close}
        onConfirm={async () => {
          const rotated = await api.post<{ secret: string }>(
            `/webhooks/${webhook.id}/rotate-secret`,
          );
          setDialog(
            <KeyShownOnce
              title={`Copy the new signing secret for ${host}`}
              secrets={[{ label: "Signing secret", value: rotated.secret }]}
              onDone={close}
            />,
          );
        }}
      />,
    );
  const remove = () =>
    setDialog(
      <ConfirmDialog
        title={`Remove the webhook for ${host}?`}
        body="Deliveries stop now, and its delivery history is deleted. This can't be undone."
        typed={host}
        typedLabel="Type the host to confirm"
        confirmLabel="Confirm and remove"
        busyLabel="Removing"
        onClose={close}
        onConfirm={async () => {
          await api.delete(`/webhooks/${webhook.id}`);
          toast({ title: `Removed the webhook for ${host}.` });
          onRemoved();
        }}
      />,
    );

  const head = (
    <>
      <div className="drawer-id">
        <span className="avatar avatar-lg avatar-svc" aria-hidden="true">
          <Icon name="send" />
        </span>
        <h2>{host}</h2>
        <div className="sub">
          <span className="mono">{webhook.id}</span>
          <CopyButton quiet text={webhook.id} label="Copy webhook ID" />
        </div>
      </div>
      <div className="drawer-badges">
        {webhook.disabledAt ? (
          <Badge tone="neutral" icon="pause">
            Off
          </Badge>
        ) : (
          <Badge tone="success" icon="ok">
            On
          </Badge>
        )}
        {failed.length > 0 && (
          <Badge tone="danger" icon="alert">
            {plural(failed.length, "failed delivery", "failed deliveries")}
          </Badge>
        )}
      </div>
      <div className="drawer-actions">
        {failed.length > 0 && (
          <Button size="sm" icon="retry" onClick={() => void replay(failed)}>
            Replay {plural(failed.length, "delivery", "deliveries")}
          </Button>
        )}
        <Button
          size="sm"
          icon="layers"
          onClick={() =>
            setDialog(
              <WebhookDialog
                webhook={webhook}
                events={events}
                onClose={close}
                onSaved={() => {
                  close();
                  onChanged();
                }}
              />,
            )
          }
        >
          Edit
        </Button>
        <span className="end">
          <Menu
            label={`More actions for ${host}`}
            items={[
              {
                label: webhook.disabledAt
                  ? "Turn on deliveries"
                  : "Turn off deliveries",
                icon: "pause",
                onSelect: () => void toggle(),
              },
              {
                label: "Rotate signing secret…",
                icon: "key",
                onSelect: rotate,
              },
              {
                label: "Remove webhook…",
                icon: "trash",
                danger: true,
                separatorBefore: true,
                onSelect: remove,
              },
            ]}
          />
        </span>
      </div>
    </>
  );

  const columns: Column<Delivery>[] = [
    {
      key: "event",
      header: "Event",
      priority: 1,
      render: (row) => <span className="mono">{row.eventType}</span>,
    },
    {
      key: "status",
      header: "Status",
      priority: 1,
      render: (row) =>
        row.status === "succeeded" ? (
          <Badge tone="success" icon="ok">
            Delivered
          </Badge>
        ) : row.status === "failed" ? (
          <Badge tone="danger" icon="alert">
            Failed
          </Badge>
        ) : (
          <Badge tone="warning" icon="clock">
            {row.attempts > 0 ? "Retrying" : "Sending"}
          </Badge>
        ),
    },
    {
      key: "when",
      header: "When",
      priority: 1,
      secondary: true,
      render: (row) => (
        <span title={timestamp(row.createdAt)}>{ago(row.createdAt)}</span>
      ),
    },
  ];

  return (
    <Drawer
      label={`Webhook ${host}`}
      type="Webhook"
      onClose={onClose}
      head={head}
    >
      <DrawerSection title="Endpoint">
        <KeyValues
          items={[
            ["Address", <span className="mono">{webhook.url}</span>],
            [
              "Events",
              <span className="mono">{webhook.events.join(", ")}</span>,
            ],
            ["Description", webhook.description || "—"],
            ["Added", date(webhook.createdAt)],
          ]}
        />
      </DrawerSection>
      <DrawerSection
        title="Deliveries"
        end={
          deliveries.data
            ? `Last ${deliveries.data.deliveries.length}`
            : undefined
        }
      >
        <DataTable
          label={`Deliveries to ${host}`}
          density="compact"
          columns={columns}
          rows={deliveries.data?.deliveries ?? []}
          rowKey={(row) => row.id}
          rowLabel={(row) => `${row.eventType} delivery`}
          onOpen={onOpenDelivery}
          loading={deliveries.loading}
          actions={(row) => (
            <button
              type="button"
              className="iconbtn"
              aria-label={`Replay the ${row.eventType} delivery`}
              title={
                row.lastError ??
                (row.lastStatus
                  ? `${host} returned ${row.lastStatus}`
                  : "Replay")
              }
              onClick={() => void replay([row])}
            >
              <Icon name="retry" />
            </button>
          )}
          empty={
            <p className="quiet-note table-note">
              No deliveries yet. They show up here once one of its events
              happens.
            </p>
          }
        />
      </DrawerSection>
      <p className="quiet-note">
        Payloads carry IDs and metadata, never content.
      </p>
    </Drawer>
  );
}

/** One delivery, stacked on its webhook's card: what was sent, what came back, and Replay. */
function DeliveryCard({
  delivery,
  host,
  onClose,
  onReplayed,
}: {
  delivery: Delivery;
  host: string;
  onClose(): void;
  onReplayed(): void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const replay = () => {
    setBusy(true);
    void api.post(`/webhook-deliveries/${delivery.id}/replay`).then(
      () => {
        toast({
          title: `Replayed the ${delivery.eventType} delivery.`,
          detail: "It goes out within a few seconds.",
        });
        onReplayed();
      },
      (error) => {
        setBusy(false);
        toast({
          title: "Couldn't replay the delivery",
          detail: error instanceof Error ? error.message : undefined,
          tone: "danger",
        });
      },
    );
  };
  const outcome =
    delivery.status === "succeeded"
      ? { tone: "success" as const, icon: "ok" as const, word: "Delivered" }
      : delivery.status === "failed"
        ? { tone: "danger" as const, icon: "alert" as const, word: "Failed" }
        : {
            tone: "warning" as const,
            icon: "clock" as const,
            word: "Retrying",
          };
  return (
    <Drawer
      label={`Delivery of ${delivery.eventType}`}
      type="Delivery"
      onClose={onClose}
      head={
        <>
          <div className="drawer-id">
            <span className="avatar avatar-lg avatar-svc" aria-hidden="true">
              <Icon name="send" />
            </span>
            <h2 className="mono">{delivery.eventType}</h2>
            <div className="sub">
              <span className="mono">{delivery.id}</span>
              <CopyButton quiet text={delivery.id} label="Copy delivery ID" />
            </div>
          </div>
          <div className="drawer-badges">
            <Badge tone={outcome.tone} icon={outcome.icon}>
              {outcome.word}
            </Badge>
          </div>
          <div className="drawer-actions">
            <Button
              size="sm"
              icon="retry"
              shortcut="r"
              busy={busy}
              busyLabel="Replaying"
              onClick={replay}
            >
              Replay
            </Button>
          </div>
        </>
      }
    >
      <DrawerSection title="Delivery">
        <KeyValues
          items={[
            ["To", <span className="mono">{host}</span>],
            ["Event ID", <span className="mono">{delivery.eventId}</span>],
            ["Created", timestamp(delivery.createdAt)],
            [
              "Delivered",
              delivery.deliveredAt
                ? timestamp(delivery.deliveredAt)
                : "Not yet",
            ],
            ["Attempts", <span className="mono">{delivery.attempts}</span>],
            [
              "Last answer",
              delivery.lastStatus ? (
                <span className="mono">HTTP {delivery.lastStatus}</span>
              ) : (
                "None yet"
              ),
            ],
            ...(delivery.lastError
              ? ([["Last error", delivery.lastError]] as Array<
                  [string, ReactNode]
                >)
              : []),
          ]}
        />
      </DrawerSection>
      <p className="quiet-note">
        The payload carried IDs and metadata, never content. Each attempt is
        signed in the Standard Webhooks format.
      </p>
    </Drawer>
  );
}
