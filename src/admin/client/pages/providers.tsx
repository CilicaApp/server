/**
 * Settings' provider sections (plan §11): cloud transcription providers, and AI providers with the
 * models people can use through them. Keys are write-only: lists show only the last four.
 */
import { type ReactNode, useState } from "react";
import { api } from "../api.ts";
import { number } from "../format.ts";
import { useLoad } from "../hooks.ts";
import { ConfirmDialog } from "../identity.tsx";
import {
  Badge,
  Button,
  FieldGroup,
  SecretInput,
  SelectField,
  State,
  Switch,
  TextField,
} from "../ui/controls.tsx";
import { Icon } from "../ui/icons.tsx";
import { Menu, Presence, useToast } from "../ui/overlays.tsx";
import { type Column, DataTable } from "../ui/table.tsx";
import { FormDialog, SectionError } from "./common.tsx";
import type { AiModel, AiProvider, TranscriptionProvider } from "./types.ts";

/** Names for provider kinds. */
const TRANSCRIPTION_KINDS = [
  { value: "soniox", label: "Soniox" },
  { value: "deepgram", label: "Deepgram" },
  { value: "assemblyai", label: "AssemblyAI" },
  { value: "openai", label: "OpenAI" },
  { value: "openai_compat", label: "OpenAI-compatible service" },
];
const AI_KINDS = [
  { value: "anthropic", label: "Anthropic" },
  { value: "openai_compat", label: "OpenAI-compatible service" },
  { value: "ollama", label: "Ollama" },
];

/** The key column: last four when set, never more. */
function KeyCell({ hasKey, last4 }: { hasKey: boolean; last4: string | null }) {
  return hasKey ? (
    <span className="mono">••••{last4 ?? ""}</span>
  ) : (
    <span className="sec">No key</span>
  );
}

/** A number field's value, or null when empty. */
function optionalNumber(text: string): number | null {
  return text.trim() === "" ? null : Number(text);
}

// ---------- Shared actions ---------- //

/** Test, replace key and remove, the same for both kinds of provider. */
function useProviderActions(
  kind: "ai" | "transcription",
  reload: () => void,
  setDialog: (dialog: ReactNode) => void,
) {
  const toast = useToast();
  const base = kind === "ai" ? "/ai/providers" : "/transcription/providers";
  const close = () => setDialog(null);
  return {
    test: async (provider: { id: string; name: string }) => {
      try {
        const result = await api.post<{ ok: boolean; message: string }>(
          `${base}/${provider.id}/test`,
        );
        toast({
          title: result.ok
            ? `${provider.name} answered.`
            : `${provider.name} didn't work`,
          detail: result.message,
          tone: result.ok ? "success" : "danger",
        });
      } catch (error) {
        toast({
          title: `Couldn't test ${provider.name}`,
          detail: (error as Error).message,
          tone: "danger",
        });
      }
    },
    replaceKey: (provider: {
      id: string;
      name: string;
      hasKey: boolean;
      keyLast4: string | null;
    }) =>
      setDialog(
        <ReplaceKeyDialog
          base={base}
          provider={provider}
          onClose={close}
          onSaved={reload}
        />,
      ),
    remove: (provider: { id: string; name: string }, consequence: string) =>
      setDialog(
        <ConfirmDialog
          title={`Remove ${provider.name}?`}
          body={consequence}
          typed={provider.name}
          typedLabel="Type the provider's name to confirm"
          confirmLabel="Confirm and remove"
          busyLabel="Removing"
          onClose={close}
          onConfirm={async () => {
            await api.delete(`${base}/${provider.id}`);
            toast({ title: `Removed ${provider.name}.` });
            reload();
          }}
        />,
      ),
  };
}

/** Replaces or removes a provider's key. The server asks for a recent sign-in first. */
function ReplaceKeyDialog({
  base,
  provider,
  onClose,
  onSaved,
}: {
  base: string;
  provider: {
    id: string;
    name: string;
    hasKey: boolean;
    keyLast4: string | null;
  };
  onClose(): void;
  onSaved(): void;
}) {
  const toast = useToast();
  const [key, setKey] = useState("");
  return (
    <FormDialog
      title={
        provider.hasKey
          ? `Replace the API key for ${provider.name}`
          : `Add an API key for ${provider.name}`
      }
      intro={`Requests use the new key at once. It's encrypted at rest and never shown again.${provider.hasKey ? ` It replaces the key ending in ${provider.keyLast4 ?? "…"}.` : ""}`}
      submitLabel="Save key"
      busyLabel="Saving"
      disabled={!key.trim()}
      onClose={onClose}
      onSubmit={async () => {
        await api.put(`${base}/${provider.id}/key`, { apiKey: key.trim() });
        toast({ title: `Saved the new key for ${provider.name}.` });
        onSaved();
      }}
    >
      <FieldGroup label="API key">
        {({ id }) => <SecretInput id={id} value={key} onChange={setKey} />}
      </FieldGroup>
    </FormDialog>
  );
}

// ---------- Transcription ---------- //

/** Cloud transcription providers. */
export function TranscriptionSection({ writable }: { writable: boolean }) {
  const toast = useToast();
  const list = useLoad(
    () =>
      api.get<{ providers: TranscriptionProvider[] }>(
        "/transcription/providers",
      ),
    [],
  );
  const [dialog, setDialog] = useState<ReactNode>(null);
  const actions = useProviderActions("transcription", list.reload, setDialog);
  const close = () => setDialog(null);
  const update = async (
    provider: TranscriptionProvider,
    body: Record<string, unknown>,
    done: string,
  ) => {
    try {
      await api.patch(`/transcription/providers/${provider.id}`, body);
      toast({ title: done });
      list.reload();
    } catch (error) {
      toast({
        title: `Couldn't change ${provider.name}`,
        detail: (error as Error).message,
        tone: "danger",
      });
    }
  };

  if (list.error && !list.data)
    return <SectionError message={list.error} onRetry={list.reload} />;
  const columns: Column<TranscriptionProvider>[] = [
    {
      key: "name",
      header: "Provider",
      priority: 1,
      render: (row) => <span className="em-strong">{row.name}</span>,
    },
    {
      key: "kind",
      header: "Service",
      priority: 2,
      secondary: true,
      render: (row) =>
        TRANSCRIPTION_KINDS.find((k) => k.value === row.kind)?.label ??
        row.kind,
    },
    {
      key: "status",
      header: "Status",
      priority: 1,
      render: (row) =>
        !row.enabled ? (
          <Badge tone="neutral" icon="pause">
            Off
          </Badge>
        ) : row.isDefault ? (
          <Badge tone="success" icon="ok">
            Default
          </Badge>
        ) : (
          <Badge tone="neutral" icon="ok">
            On
          </Badge>
        ),
    },
    {
      key: "key",
      header: "Key",
      priority: 2,
      render: (row) => <KeyCell hasKey={row.hasKey} last4={row.keyLast4} />,
    },
    {
      key: "limit",
      header: "Streams at once",
      priority: 3,
      numeric: true,
      render: (row) =>
        row.maxConcurrent ? number(row.maxConcurrent) : "No cap",
    },
  ];
  return (
    <div className="panel panel-flush-body">
      <DataTable
        label="Transcription providers"
        columns={columns}
        rows={list.data?.providers ?? []}
        rowKey={(row) => row.id}
        rowLabel={(row) => row.name}
        loading={list.loading}
        onOpen={
          writable
            ? (row) =>
                setDialog(
                  <TranscriptionDialog
                    provider={row}
                    onClose={close}
                    onSaved={list.reload}
                  />,
                )
            : undefined
        }
        actions={
          writable
            ? (row) => (
                <Menu
                  label={`Actions for ${row.name}`}
                  items={[
                    {
                      label: "Edit",
                      icon: "gear",
                      onSelect: () =>
                        setDialog(
                          <TranscriptionDialog
                            provider={row}
                            onClose={close}
                            onSaved={list.reload}
                          />,
                        ),
                    },
                    ...(!row.isDefault
                      ? [
                          {
                            label: "Make default",
                            icon: "check" as const,
                            onSelect: () =>
                              void update(
                                row,
                                { isDefault: true },
                                `${row.name} is now where audio goes.`,
                              ),
                          },
                        ]
                      : []),
                    {
                      label: row.enabled ? "Turn off" : "Turn on",
                      icon: "pause",
                      onSelect: () =>
                        void update(
                          row,
                          { enabled: !row.enabled },
                          row.enabled
                            ? `Turned off ${row.name}.`
                            : `Turned on ${row.name}.`,
                        ),
                    },
                    {
                      label: "Test connection",
                      icon: "activity",
                      onSelect: () => void actions.test(row),
                    },
                    {
                      label: row.hasKey ? "Replace key…" : "Add key…",
                      icon: "key",
                      onSelect: () => actions.replaceKey(row),
                    },
                    {
                      label: "Remove provider…",
                      icon: "trash",
                      danger: true,
                      separatorBefore: true,
                      onSelect: () =>
                        actions.remove(
                          row,
                          "New streams stop using it at once; streams already open finish. This can't be undone.",
                        ),
                    },
                  ]}
                />
              )
            : undefined
        }
        empty={
          <State
            icon="activity"
            title="No transcription providers yet"
            actions={
              writable && (
                <Button
                  size="sm"
                  icon="plus"
                  onClick={() =>
                    setDialog(
                      <TranscriptionDialog
                        onClose={close}
                        onSaved={list.reload}
                      />,
                    )
                  }
                >
                  Add a provider
                </Button>
              )
            }
          >
            Add one to offer cloud transcription. Without one, people transcribe
            on their own devices.
          </State>
        }
      />
      {writable && !!list.data?.providers.length && (
        <div className="tbl-foot">
          <span>The first provider you add becomes the default.</span>
          <span className="end">
            <Button
              size="sm"
              icon="plus"
              onClick={() =>
                setDialog(
                  <TranscriptionDialog onClose={close} onSaved={list.reload} />,
                )
              }
            >
              Add a provider
            </Button>
          </span>
        </div>
      )}
      <Presence>{dialog}</Presence>
    </div>
  );
}

/** Adds or edits a transcription provider. The key is added here, and replaced on its own later. */
function TranscriptionDialog({
  provider,
  onClose,
  onSaved,
}: {
  provider?: TranscriptionProvider;
  onClose(): void;
  onSaved(): void;
}) {
  const toast = useToast();
  const [kind, setKind] = useState(provider?.kind ?? "soniox");
  const [name, setName] = useState(provider?.name ?? "Soniox");
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl ?? "");
  const [model, setModel] = useState(provider?.model ?? "");
  const [apiKey, setApiKey] = useState("");
  const [credits, setCredits] = useState(
    provider?.creditsPerHour?.toString() ?? "",
  );
  const [streams, setStreams] = useState(
    provider?.maxConcurrent?.toString() ?? "",
  );
  const [enabled, setEnabled] = useState(provider?.enabled ?? true);
  const numbersValid = [credits, streams].every(
    (text) => text.trim() === "" || Number.isInteger(Number(text)),
  );
  return (
    <FormDialog
      wide
      title={
        provider ? `Edit ${provider.name}` : "Add a transcription provider"
      }
      submitLabel={provider ? "Save changes" : "Add provider"}
      busyLabel="Saving"
      disabled={
        !name.trim() ||
        !numbersValid ||
        (kind === "openai_compat" && !baseUrl.trim())
      }
      onClose={onClose}
      onSubmit={async () => {
        const body = {
          name: name.trim(),
          baseUrl: baseUrl.trim() || (provider ? null : undefined),
          model: model.trim() || (provider ? null : undefined),
          creditsPerHour: optionalNumber(credits),
          maxConcurrent: optionalNumber(streams),
          enabled,
        };
        if (provider)
          await api.patch(`/transcription/providers/${provider.id}`, body);
        else
          await api.post("/transcription/providers", {
            ...body,
            kind,
            apiKey: apiKey.trim() || undefined,
          });
        toast({
          title: provider ? `Saved ${name.trim()}.` : `Added ${name.trim()}.`,
        });
        onSaved();
      }}
    >
      {!provider && (
        <FieldGroup label="Service">
          {({ id }) => (
            <SelectField
              id={id}
              value={kind}
              options={TRANSCRIPTION_KINDS}
              onChange={(event) => {
                setKind(event.target.value as TranscriptionProvider["kind"]);
                setName(
                  TRANSCRIPTION_KINDS.find(
                    (k) => k.value === event.target.value,
                  )!.label,
                );
              }}
            />
          )}
        </FieldGroup>
      )}
      <FieldGroup label="Name">
        {({ id }) => (
          <TextField
            id={id}
            autoFocus
            maxLength={60}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        )}
      </FieldGroup>
      <FieldGroup
        label="Address"
        help={
          kind === "openai_compat"
            ? "Required: the service's API root."
            : "Leave empty for the service's standard address."
        }
      >
        {({ id, describedBy }) => (
          <TextField
            id={id}
            mono
            aria-describedby={describedBy}
            placeholder="https://"
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
          />
        )}
      </FieldGroup>
      <FieldGroup
        label="Model"
        help="Leave empty to use the service's default."
      >
        {({ id, describedBy }) => (
          <TextField
            id={id}
            mono
            aria-describedby={describedBy}
            value={model}
            onChange={(event) => setModel(event.target.value)}
          />
        )}
      </FieldGroup>
      {!provider && (
        <FieldGroup
          label="API key"
          help="Encrypted at rest. Never shown again after saving."
        >
          {({ id }) => (
            <SecretInput id={id} value={apiKey} onChange={setApiKey} />
          )}
        </FieldGroup>
      )}
      <div className="quota-grid">
        <FieldGroup
          label="Credits per hour"
          help="Recorded with usage for billing. Empty records none."
        >
          {({ id, describedBy }) => (
            <TextField
              id={id}
              inputMode="numeric"
              aria-describedby={describedBy}
              value={credits}
              onChange={(event) => setCredits(event.target.value)}
            />
          )}
        </FieldGroup>
        <FieldGroup
          label="Streams at once"
          help="Keep it below the provider's own limit. Empty is no cap."
        >
          {({ id, describedBy }) => (
            <TextField
              id={id}
              inputMode="numeric"
              aria-describedby={describedBy}
              value={streams}
              onChange={(event) => setStreams(event.target.value)}
            />
          )}
        </FieldGroup>
      </div>
      <div className="setrow">
        <div className="t" id="tp-enabled">
          On
        </div>
        <Switch
          checked={enabled}
          onChange={setEnabled}
          labelledBy="tp-enabled"
        />
      </div>
    </FormDialog>
  );
}

// ---------- AI ---------- //

/** AI providers, and the models offered through them. */
export function AiSection({ writable }: { writable: boolean }) {
  const toast = useToast();
  const list = useLoad(
    () =>
      api.get<{ providers: AiProvider[]; models: AiModel[] }>("/ai/providers"),
    [],
  );
  const [dialog, setDialog] = useState<ReactNode>(null);
  const actions = useProviderActions("ai", list.reload, setDialog);
  const close = () => setDialog(null);
  const providers = list.data?.providers ?? [];
  const models = list.data?.models ?? [];
  const providerName = (id: string) =>
    providers.find((p) => p.id === id)?.name ?? "—";

  const patch = async (
    path: string,
    body: Record<string, unknown>,
    done: string,
  ) => {
    try {
      await api.patch(path, body);
      toast({ title: done });
      list.reload();
    } catch (error) {
      toast({
        title: "Couldn't save the change",
        detail: (error as Error).message,
        tone: "danger",
      });
    }
  };
  const removeModel = (model: AiModel) =>
    setDialog(
      <ConfirmDialog
        title={`Stop offering ${model.displayName}?`}
        body="Apps stop listing it, and requests that ask for it are refused. This can't be undone; add it again to offer it later."
        confirmLabel="Confirm and remove"
        busyLabel="Removing"
        onClose={close}
        onConfirm={async () => {
          await api.delete(`/ai/models/${encodeURIComponent(model.id)}`);
          toast({ title: `Stopped offering ${model.displayName}.` });
          list.reload();
        }}
      />,
    );

  if (list.error && !list.data)
    return <SectionError message={list.error} onRetry={list.reload} />;
  const providerColumns: Column<AiProvider>[] = [
    {
      key: "name",
      header: "Provider",
      priority: 1,
      render: (row) => <span className="em-strong">{row.name}</span>,
    },
    {
      key: "kind",
      header: "Service",
      priority: 2,
      secondary: true,
      render: (row) =>
        AI_KINDS.find((k) => k.value === row.kind)?.label ?? row.kind,
    },
    {
      key: "status",
      header: "Status",
      priority: 1,
      render: (row) =>
        row.enabled ? (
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
      render: (row) => <KeyCell hasKey={row.hasKey} last4={row.keyLast4} />,
    },
    {
      key: "address",
      header: "Address",
      priority: 3,
      secondary: true,
      render: (row) => <span className="mono">{row.baseUrl}</span>,
    },
  ];
  const modelColumns: Column<AiModel>[] = [
    {
      key: "name",
      header: "Model",
      priority: 1,
      render: (row) => <span className="em-strong">{row.displayName}</span>,
    },
    {
      key: "id",
      header: "ID apps send",
      priority: 2,
      render: (row) => <span className="mono">{row.id}</span>,
    },
    {
      key: "provider",
      header: "Provider",
      priority: 3,
      secondary: true,
      render: (row) => providerName(row.providerId),
    },
    {
      key: "status",
      header: "Status",
      priority: 1,
      render: (row) =>
        row.enabled ? (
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
      key: "price",
      header: "Credits per M tokens",
      priority: 2,
      numeric: true,
      render: (row) =>
        `${number(row.inputCreditsPerMTok)} in · ${number(row.outputCreditsPerMTok)} out`,
    },
  ];
  return (
    <div className="stack">
      <div className="panel panel-flush-body">
        <div className="panel-head">
          <h3>Providers</h3>
          {writable && (
            <span className="end">
              <Button
                size="sm"
                icon="plus"
                onClick={() =>
                  setDialog(
                    <AiProviderDialog onClose={close} onSaved={list.reload} />,
                  )
                }
              >
                Add a provider
              </Button>
            </span>
          )}
        </div>
        <DataTable
          label="AI providers"
          columns={providerColumns}
          rows={providers}
          rowKey={(row) => row.id}
          rowLabel={(row) => row.name}
          loading={list.loading}
          onOpen={
            writable
              ? (row) =>
                  setDialog(
                    <AiProviderDialog
                      provider={row}
                      onClose={close}
                      onSaved={list.reload}
                    />,
                  )
              : undefined
          }
          actions={
            writable
              ? (row) => (
                  <Menu
                    label={`Actions for ${row.name}`}
                    items={[
                      {
                        label: "Edit",
                        icon: "gear",
                        onSelect: () =>
                          setDialog(
                            <AiProviderDialog
                              provider={row}
                              onClose={close}
                              onSaved={list.reload}
                            />,
                          ),
                      },
                      {
                        label: row.enabled ? "Turn off" : "Turn on",
                        icon: "pause",
                        onSelect: () =>
                          void patch(
                            `/ai/providers/${row.id}`,
                            { enabled: !row.enabled },
                            row.enabled
                              ? `Turned off ${row.name}.`
                              : `Turned on ${row.name}.`,
                          ),
                      },
                      {
                        label: "Test connection",
                        icon: "activity",
                        onSelect: () => void actions.test(row),
                      },
                      {
                        label: row.hasKey ? "Replace key…" : "Add key…",
                        icon: "key",
                        onSelect: () => actions.replaceKey(row),
                      },
                      {
                        label: "Remove provider…",
                        icon: "trash",
                        danger: true,
                        separatorBefore: true,
                        onSelect: () =>
                          actions.remove(
                            row,
                            "Every model offered through it goes too, and requests for them are refused. This can't be undone.",
                          ),
                      },
                    ]}
                  />
                )
              : undefined
          }
          empty={
            <State icon="bot" title="No AI providers yet">
              Add Anthropic, an OpenAI-compatible service or a local Ollama,
              then offer its models.
            </State>
          }
        />
      </div>
      <div className="panel panel-flush-body">
        <div className="panel-head">
          <h3>Models</h3>
          {writable && providers.length > 0 && (
            <span className="end">
              <Button
                size="sm"
                icon="plus"
                onClick={() =>
                  setDialog(
                    <AiModelDialog
                      providers={providers}
                      onClose={close}
                      onSaved={list.reload}
                    />,
                  )
                }
              >
                Offer a model
              </Button>
            </span>
          )}
        </div>
        <DataTable
          label="AI models"
          columns={modelColumns}
          rows={models}
          rowKey={(row) => row.id}
          rowLabel={(row) => row.displayName}
          loading={list.loading}
          onOpen={
            writable
              ? (row) =>
                  setDialog(
                    <AiModelDialog
                      model={row}
                      providers={providers}
                      onClose={close}
                      onSaved={list.reload}
                    />,
                  )
              : undefined
          }
          actions={
            writable
              ? (row) => (
                  <Menu
                    label={`Actions for ${row.displayName}`}
                    items={[
                      {
                        label: "Edit",
                        icon: "gear",
                        onSelect: () =>
                          setDialog(
                            <AiModelDialog
                              model={row}
                              providers={providers}
                              onClose={close}
                              onSaved={list.reload}
                            />,
                          ),
                      },
                      {
                        label: row.enabled ? "Turn off" : "Turn on",
                        icon: "pause",
                        onSelect: () =>
                          void patch(
                            `/ai/models/${encodeURIComponent(row.id)}`,
                            { enabled: !row.enabled },
                            row.enabled
                              ? `Turned off ${row.displayName}.`
                              : `Turned on ${row.displayName}.`,
                          ),
                      },
                      {
                        label: "Stop offering…",
                        icon: "trash",
                        danger: true,
                        separatorBefore: true,
                        onSelect: () => removeModel(row),
                      },
                    ]}
                  />
                )
              : undefined
          }
          empty={
            <p className="quiet-note table-note">
              {providers.length
                ? "No models offered yet. Offer one so people can use AI through this server."
                : "Add a provider first, then offer its models."}
            </p>
          }
        />
      </div>
      <Presence>{dialog}</Presence>
    </div>
  );
}

/** Adds or edits an AI provider. */
function AiProviderDialog({
  provider,
  onClose,
  onSaved,
}: {
  provider?: AiProvider;
  onClose(): void;
  onSaved(): void;
}) {
  const toast = useToast();
  const [kind, setKind] = useState(provider?.kind ?? "anthropic");
  const [name, setName] = useState(provider?.name ?? "Anthropic");
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  return (
    <FormDialog
      title={provider ? `Edit ${provider.name}` : "Add an AI provider"}
      submitLabel={provider ? "Save changes" : "Add provider"}
      busyLabel="Saving"
      disabled={!name.trim() || (!!provider && !baseUrl.trim())}
      onClose={onClose}
      onSubmit={async () => {
        if (provider)
          await api.patch(`/ai/providers/${provider.id}`, {
            name: name.trim(),
            baseUrl: baseUrl.trim(),
          });
        else
          await api.post("/ai/providers", {
            kind,
            name: name.trim(),
            baseUrl: baseUrl.trim() || undefined,
            apiKey: apiKey.trim() || undefined,
          });
        toast({
          title: provider ? `Saved ${name.trim()}.` : `Added ${name.trim()}.`,
        });
        onSaved();
      }}
    >
      {!provider && (
        <FieldGroup label="Service">
          {({ id }) => (
            <SelectField
              id={id}
              value={kind}
              options={AI_KINDS}
              onChange={(event) => {
                setKind(event.target.value as AiProvider["kind"]);
                setName(
                  AI_KINDS.find((k) => k.value === event.target.value)!.label,
                );
              }}
            />
          )}
        </FieldGroup>
      )}
      <FieldGroup label="Name">
        {({ id }) => (
          <TextField
            id={id}
            autoFocus
            maxLength={60}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        )}
      </FieldGroup>
      <FieldGroup
        label="Address"
        help={
          provider
            ? "The API root."
            : "Leave empty for the standard one. OpenAI-compatible services and Ollama use the root that ends in /v1."
        }
      >
        {({ id, describedBy }) => (
          <TextField
            id={id}
            mono
            aria-describedby={describedBy}
            placeholder="https://"
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
          />
        )}
      </FieldGroup>
      {!provider && (
        <FieldGroup
          label="API key"
          help="Encrypted at rest. Never shown again after saving. A local Ollama needs none."
        >
          {({ id }) => (
            <SecretInput id={id} value={apiKey} onChange={setApiKey} />
          )}
        </FieldGroup>
      )}
    </FormDialog>
  );
}

/** Offers a model, or edits one. Its public id and provider can't change later. */
function AiModelDialog({
  model,
  providers,
  onClose,
  onSaved,
}: {
  model?: AiModel;
  providers: AiProvider[];
  onClose(): void;
  onSaved(): void;
}) {
  const toast = useToast();
  const [id, setId] = useState(model?.id ?? "");
  const [providerId, setProviderId] = useState(
    model?.providerId ?? providers[0]?.id ?? "",
  );
  const [upstream, setUpstream] = useState(model?.upstreamModel ?? "");
  const [displayName, setDisplayName] = useState(model?.displayName ?? "");
  const [input, setInput] = useState(String(model?.inputCreditsPerMTok ?? 0));
  const [output, setOutput] = useState(
    String(model?.outputCreditsPerMTok ?? 0),
  );
  const [context, setContext] = useState(
    model?.contextWindow?.toString() ?? "",
  );
  const [sortOrder, setSortOrder] = useState(String(model?.sortOrder ?? 0));
  const idValid = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/.test(id);
  const numbers =
    [input, output, sortOrder].every((text) =>
      Number.isInteger(Number(text)),
    ) &&
    (context === "" || Number.isInteger(Number(context)));
  return (
    <FormDialog
      wide
      title={model ? `Edit ${model.displayName}` : "Offer a model"}
      submitLabel={model ? "Save changes" : "Offer model"}
      busyLabel="Saving"
      disabled={
        (!model && (!idValid || !providerId)) ||
        !upstream.trim() ||
        !displayName.trim() ||
        !numbers
      }
      onClose={onClose}
      onSubmit={async () => {
        const body = {
          upstreamModel: upstream.trim(),
          displayName: displayName.trim(),
          inputCreditsPerMTok: Number(input),
          outputCreditsPerMTok: Number(output),
          contextWindow: optionalNumber(context),
          sortOrder: Number(sortOrder),
        };
        if (model)
          await api.patch(`/ai/models/${encodeURIComponent(model.id)}`, body);
        else await api.post("/ai/models", { ...body, id, providerId });
        toast({
          title: model
            ? `Saved ${displayName.trim()}.`
            : `Now offering ${displayName.trim()}.`,
        });
        onSaved();
      }}
    >
      {!model && (
        <>
          <FieldGroup label="Provider">
            {({ id: fieldId }) => (
              <SelectField
                id={fieldId}
                value={providerId}
                options={providers.map((p) => ({ value: p.id, label: p.name }))}
                onChange={(event) => setProviderId(event.target.value)}
              />
            )}
          </FieldGroup>
          <FieldGroup
            label="ID apps send"
            help="What the app asks for. It can't change later."
            error={
              id && !idValid
                ? "Use letters, numbers, dots, colons, slashes and hyphens."
                : null
            }
          >
            {({ id: fieldId, describedBy, invalid }) => (
              <TextField
                id={fieldId}
                mono
                autoFocus
                invalid={invalid}
                aria-describedby={describedBy}
                value={id}
                onChange={(event) => setId(event.target.value.trim())}
              />
            )}
          </FieldGroup>
        </>
      )}
      <FieldGroup label="Upstream model" help="What the provider calls it.">
        {({ id: fieldId, describedBy }) => (
          <TextField
            id={fieldId}
            mono
            aria-describedby={describedBy}
            value={upstream}
            onChange={(event) => setUpstream(event.target.value)}
          />
        )}
      </FieldGroup>
      <FieldGroup label="Display name">
        {({ id: fieldId }) => (
          <TextField
            id={fieldId}
            maxLength={80}
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
          />
        )}
      </FieldGroup>
      <div className="quota-grid">
        <FieldGroup label="Input credits per million tokens">
          {({ id: fieldId }) => (
            <TextField
              id={fieldId}
              inputMode="numeric"
              value={input}
              onChange={(event) => setInput(event.target.value)}
            />
          )}
        </FieldGroup>
        <FieldGroup label="Output credits per million tokens">
          {({ id: fieldId }) => (
            <TextField
              id={fieldId}
              inputMode="numeric"
              value={output}
              onChange={(event) => setOutput(event.target.value)}
            />
          )}
        </FieldGroup>
        <FieldGroup label="Context window" help="In tokens. Empty if unknown.">
          {({ id: fieldId, describedBy }) => (
            <TextField
              id={fieldId}
              inputMode="numeric"
              aria-describedby={describedBy}
              value={context}
              onChange={(event) => setContext(event.target.value)}
            />
          )}
        </FieldGroup>
        <FieldGroup label="Order" help="Lower numbers are listed first.">
          {({ id: fieldId, describedBy }) => (
            <TextField
              id={fieldId}
              inputMode="numeric"
              aria-describedby={describedBy}
              value={sortOrder}
              onChange={(event) => setSortOrder(event.target.value)}
            />
          )}
        </FieldGroup>
      </div>
      <p className="fineprint">
        <Icon name="info" />
        Credits price each request against the AI allowance in people's plans.
      </p>
    </FormDialog>
  );
}
