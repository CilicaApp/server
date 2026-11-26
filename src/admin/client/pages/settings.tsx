/**
 * Settings: every runtime setting from `GET /api/admin/settings`, with environment-locked fields
 * and write-only secrets, a sticky save bar, and the AI and transcription providers.
 */
import { type ReactNode, useEffect, useId, useState } from "react";
import { api } from "../api.ts";
import { useLoad } from "../hooks.ts";
import { useAdmin } from "../session.tsx";
import {
  Button,
  LockedField,
  SecretInput,
  SelectField,
  State,
  Switch,
  TextField,
} from "../ui/controls.tsx";
import { Icon } from "../ui/icons.tsx";
import { PageHeader } from "../ui/layout.tsx";
import { useToast } from "../ui/overlays.tsx";
import { AiSection, TranscriptionSection } from "./providers.tsx";
import type { SettingView } from "./types.ts";

// ---------- What each setting looks like ---------- //

type Kind =
  | { type: "text"; placeholder?: string; mono?: boolean }
  | { type: "select"; options: Array<{ value: string; label: string }> }
  | { type: "switch" }
  | { type: "list"; placeholder: string }
  | { type: "secret" };

/** Labels and controls for each setting the server knows. Unknown ones show as text. */
const FIELDS: Record<string, { label: string; kind: Kind }> = {
  "server.name": {
    label: "Server name",
    kind: { type: "text", placeholder: "Cilica" },
  },
  "signup.policy": {
    label: "Sign-up policy",
    kind: {
      type: "select",
      options: [
        { value: "open", label: "Anyone can sign up" },
        { value: "invite", label: "Invite only" },
        { value: "domains", label: "People with an allowed email domain" },
        { value: "closed", label: "Closed" },
      ],
    },
  },
  "signup.allowedDomains": {
    label: "Allowed email domains",
    kind: { type: "list", placeholder: "example.com, example.org" },
  },
  "auth.password": { label: "Email and password", kind: { type: "switch" } },
  "auth.magicLink": {
    label: "Sign-in links by email",
    kind: { type: "switch" },
  },
  "email.transport": {
    label: "How email is sent",
    kind: {
      type: "select",
      options: [
        { value: "log", label: "Don't send; write to the log" },
        { value: "smtp", label: "SMTP" },
        { value: "resend", label: "Resend" },
        { value: "postmark", label: "Postmark" },
      ],
    },
  },
  "email.from": {
    label: "From address",
    kind: { type: "text", placeholder: "Cilica <hello@example.com>" },
  },
  "email.smtpUrl": { label: "SMTP server", kind: { type: "secret" } },
  "email.apiKey": { label: "Email API key", kind: { type: "secret" } },
  "webEditor.enabled": {
    label: "Web editor",
    kind: { type: "switch" },
  },
  "links.upgrade": {
    label: "Upgrade link",
    kind: { type: "text", placeholder: "https://", mono: true },
  },
  "links.billing": {
    label: "Billing link",
    kind: { type: "text", placeholder: "https://", mono: true },
  },
  "links.privacy": {
    label: "Privacy link",
    kind: { type: "text", placeholder: "https://", mono: true },
  },
  "links.support": {
    label: "Support link",
    kind: { type: "text", placeholder: "https://", mono: true },
  },
};

/** Settings groups, in the order of the section index. */
const GROUPS: Array<{
  id: string;
  title: string;
  description: string;
  prefix: string[];
}> = [
  {
    id: "signin",
    title: "Sign-up and sign-in",
    description:
      "Who can create an account here, and how people sign in. Admins always need a passkey or two-factor.",
    prefix: ["signup.", "auth."],
  },
  {
    id: "email",
    title: "Email",
    description:
      "How the server sends sign-in links, confirmations and password resets.",
    prefix: ["email."],
  },
  {
    id: "webeditor",
    title: "Web editor",
    description:
      "Cilica in the browser at /app, for people whose plan includes it. Notes stay end-to-end encrypted: browsers unlock with another device or the recovery key.",
    prefix: ["webEditor."],
  },
  {
    id: "links",
    title: "Operator links",
    description:
      "Where the app's Upgrade, Billing, Privacy and Help buttons go. Leave one empty to hide it.",
    prefix: ["links."],
  },
  {
    id: "branding",
    title: "Name and branding",
    description:
      "What people see when they sign in from the app, and in emails.",
    prefix: ["server."],
  },
];

/** A change waiting to be saved: the new value, or for a secret the text that replaces it. */
type Draft = Record<string, unknown>;

// ---------- Page ---------- //

/** The settings page. */
export function SettingsPage() {
  const { access } = useAdmin();
  const toast = useToast();
  const settings = useLoad(
    () => api.get<{ settings: SettingView[] }>("/settings"),
    [],
  );
  const [draft, setDraft] = useState<Draft>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [section, setSection] = useState(location.hash.slice(1) || "signin");
  const writable = access.can("settings:write");
  const changes = Object.keys(draft).length;

  // Leaving with unsaved changes asks first
  useEffect(() => {
    if (!changes) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [changes]);

  // Open the section named in the address (the overview links here)
  useEffect(() => {
    if (!settings.data || !location.hash) return;
    document.getElementById(`s-${location.hash.slice(1)}`)?.scrollIntoView();
  }, [settings.data]);

  const change = (key: string, value: unknown, original: unknown) => {
    setErrors(({ [key]: _, ...rest }) => rest);
    setDraft(({ [key]: _, ...rest }) =>
      JSON.stringify(value) === JSON.stringify(original)
        ? rest
        : { ...rest, [key]: value },
    );
  };

  const save = async () => {
    setSaving(true);
    const failed: Record<string, string> = {};
    for (const [key, value] of Object.entries(draft)) {
      try {
        await api.put(`/settings/${key}`, { value });
      } catch (error) {
        failed[key] = (error as Error).message;
      }
    }
    setSaving(false);
    setErrors(failed);
    setDraft(
      Object.fromEntries(
        Object.entries(draft).filter(([key]) => key in failed),
      ),
    );
    settings.reload();
    const saved = changes - Object.keys(failed).length;
    if (Object.keys(failed).length) {
      toast({
        title: `Couldn't save ${Object.keys(failed).length} of ${changes} changes`,
        detail: "Each one says what went wrong.",
        tone: "danger",
      });
      document.querySelector<HTMLElement>("[aria-invalid='true']")?.focus();
    } else
      toast({
        title: saved === 1 ? "Saved 1 change." : `Saved ${saved} changes.`,
        detail: "It applies to everyone on this server now.",
      });
  };

  if (settings.error && !settings.data)
    return (
      <div className="page">
        <PageHeader title="Settings" />
        <State
          icon="alert"
          bad
          title="Couldn't load settings"
          actions={
            <Button size="sm" icon="retry" onClick={settings.reload}>
              Try again
            </Button>
          }
        >
          {settings.error}
        </State>
      </div>
    );

  const views = settings.data?.settings ?? [];
  const index = [
    ...GROUPS.map((group) => ({ id: group.id, title: group.title })),
    { id: "transcription", title: "Transcription" },
    { id: "ai", title: "AI" },
  ];
  return (
    <div className="page">
      <PageHeader
        title="Settings"
        sub={
          writable
            ? "Changes apply to everyone on this server as soon as you save."
            : "You can read these settings. Only Admin and Owner roles can change them."
        }
      />
      <div className="settings-layout">
        <nav className="settings-index" aria-label="Settings sections">
          {index.map((entry) => (
            <a
              key={entry.id}
              href={`#${entry.id}`}
              aria-current={section === entry.id ? "true" : undefined}
              onClick={(event) => {
                event.preventDefault();
                setSection(entry.id);
                history.replaceState(null, "", `#${entry.id}`);
                document
                  .getElementById(`s-${entry.id}`)
                  ?.scrollIntoView({ behavior: "smooth" });
              }}
            >
              {entry.title}
            </a>
          ))}
        </nav>
        <div>
          {GROUPS.map((group) => {
            const inGroup = views.filter((view) =>
              group.prefix.some((prefix) => view.key.startsWith(prefix)),
            );
            if (!inGroup.length) return null;
            return (
              <section
                className="sgroup"
                id={`s-${group.id}`}
                key={group.id}
                aria-labelledby={`h-${group.id}`}
              >
                <h2 id={`h-${group.id}`}>{group.title}</h2>
                <p>{group.description}</p>
                <div className="panel">
                  {inGroup.map((view) => (
                    <SettingRow
                      key={view.key}
                      view={view}
                      draft={draft}
                      error={errors[view.key]}
                      readOnly={!writable}
                      onChange={(value) =>
                        change(
                          view.key,
                          value,
                          view.secret ? undefined : view.value,
                        )
                      }
                    />
                  ))}
                </div>
              </section>
            );
          })}
          <section
            className="sgroup"
            id="s-transcription"
            aria-labelledby="h-transcription"
          >
            <h2 id="h-transcription">Transcription</h2>
            <p>
              Audio passes through the server's memory to the provider and is
              never stored. The enabled default provider is where people's audio
              goes.
            </p>
            <TranscriptionSection writable={writable} />
          </section>
          <section className="sgroup" id="s-ai" aria-labelledby="h-ai">
            <h2 id="h-ai">AI</h2>
            <p>
              Providers and the models people can use through the AI gateway,
              priced in credits against each plan's allowance. Requests and
              replies aren't stored.
            </p>
            <AiSection writable={writable} />
          </section>
          {changes > 0 && (
            <div className="savebar" role="region" aria-label="Unsaved changes">
              <span className="t" aria-live="polite">
                {changes === 1
                  ? "1 unsaved change"
                  : `${changes} unsaved changes`}
              </span>
              <span className="end">
                <Button
                  kind="quiet"
                  size="sm"
                  onClick={() => {
                    setDraft({});
                    setErrors({});
                  }}
                >
                  Discard
                </Button>
                <Button
                  kind="primary"
                  size="sm"
                  busy={saving}
                  busyLabel="Saving"
                  onClick={() => void save()}
                >
                  Save changes
                </Button>
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** One setting: label and description, then its control (or the locked value). */
function SettingRow({
  view,
  draft,
  error,
  readOnly,
  onChange,
}: {
  view: SettingView;
  draft: Draft;
  error?: string;
  readOnly: boolean;
  onChange(value: unknown): void;
}) {
  const field = FIELDS[view.key] ?? {
    label: view.key,
    kind: { type: "text" } as Kind,
  };
  const labelId = useId();
  const inputId = useId();
  const value = view.key in draft ? draft[view.key] : view.value;
  const changed = view.key in draft;
  let control: ReactNode;

  if (view.lockedBy) {
    control = (
      <LockedField
        labelledBy={labelId}
        variable={view.lockedBy}
        mono={
          field.kind.type === "secret" ||
          (field.kind.type === "text" && field.kind.mono)
        }
        value={
          field.kind.type === "secret"
            ? "Set by the environment"
            : display(field.kind, view.value)
        }
      />
    );
  } else if (field.kind.type === "switch") {
    control = (
      <Switch
        checked={value === true}
        disabled={readOnly}
        labelledBy={labelId}
        onChange={onChange}
      />
    );
  } else if (field.kind.type === "select") {
    control = (
      <SelectField
        id={inputId}
        disabled={readOnly}
        value={String(value)}
        options={field.kind.options}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={!!error || undefined}
      />
    );
  } else if (field.kind.type === "list") {
    const text = Array.isArray(value) ? value.join(", ") : String(value);
    control = (
      <TextField
        id={inputId}
        readOnly={readOnly}
        invalid={!!error}
        placeholder={field.kind.placeholder}
        defaultValue={text}
        onBlur={(event) =>
          onChange(
            event.target.value
              .split(/[\s,]+/)
              .map((part) => part.trim().toLowerCase())
              .filter(Boolean),
          )
        }
      />
    );
  } else if (field.kind.type === "secret") {
    control = (
      <SecretSetting
        set={view.value === true}
        readOnly={readOnly}
        labelledBy={labelId}
        replacing={changed ? String(draft[view.key]) : null}
        onChange={onChange}
        invalid={!!error}
      />
    );
  } else {
    control = (
      <TextField
        id={inputId}
        readOnly={readOnly}
        invalid={!!error}
        mono={field.kind.mono}
        placeholder={field.kind.placeholder}
        value={String(value ?? "")}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  }

  return (
    <div className="frow">
      <div className="lhs">
        <div className="lbl-row">
          {field.kind.type === "switch" ||
          field.kind.type === "secret" ||
          view.lockedBy ? (
            <span className="lbl" id={labelId}>
              {field.label}
            </span>
          ) : (
            <label className="lbl" id={labelId} htmlFor={inputId}>
              {field.label}
            </label>
          )}
        </div>
        {view.lockedBy && (
          <span className="badge b-neutral badge-inline">
            <Icon name="lock" />
            Set by environment
          </span>
        )}
        <div className="d">{view.description}</div>
      </div>
      <div>
        {control}
        {changed && !view.secret && (
          <p className="secret-meta">
            <span className="badge b-warning badge-inline">
              <Icon name="warn" />
              Unsaved
            </span>
          </p>
        )}
        {error && (
          <p className="help help-error" role="alert">
            <Icon name="alert" />
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

/** A value as words, for locked fields. */
function display(kind: Kind, value: unknown): string {
  if (kind.type === "select")
    return (
      kind.options.find((option) => option.value === value)?.label ??
      String(value)
    );
  if (kind.type === "switch") return value ? "On" : "Off";
  if (Array.isArray(value)) return value.join(", ") || "None";
  return String(value ?? "") || "Not set";
}

/**
 * A stored secret is write-only: it shows that it's set and offers Replace. Reveal only shows
 * what's being typed now.
 */
export function SecretSetting({
  set,
  hint,
  readOnly,
  labelledBy,
  replacing,
  onChange,
  invalid,
}: {
  set: boolean;
  hint?: string | null;
  readOnly: boolean;
  labelledBy: string;
  replacing: string | null;
  onChange(value: string | undefined): void;
  invalid?: boolean;
}) {
  const [editing, setEditing] = useState(!set);
  if (!editing && replacing === null)
    return (
      <div>
        <div
          className="field field-locked field-mono"
          role="textbox"
          aria-readonly="true"
          aria-labelledby={labelledBy}
          tabIndex={0}
        >
          <Icon name="key" />
          <span className="val">{set ? `••••${hint ?? ""}` : "Not set"}</span>
          {!readOnly && (
            <button
              type="button"
              className="btn btn-quiet btn-sm field-btn"
              onClick={() => setEditing(true)}
            >
              Replace
            </button>
          )}
        </div>
        <p className="secret-meta">
          Encrypted at rest. Never shown again after saving.
        </p>
      </div>
    );
  return (
    <div>
      <SecretInput
        value={replacing ?? ""}
        labelledBy={labelledBy}
        invalid={invalid}
        placeholder={set ? "Paste the new value" : "Paste the value"}
        onChange={(value) => onChange(value === "" ? undefined : value)}
      />
      <p className="secret-meta">
        {replacing ? (
          <>
            <span className="badge b-warning badge-inline">
              <Icon name="warn" />
              Unsaved
            </span>
            {set
              ? `Replaces the stored value${hint ? ` ending in ${hint}` : ""}.`
              : "Encrypted at rest once saved."}
          </>
        ) : (
          "Encrypted at rest. Never shown again after saving."
        )}
        {set && (
          <button
            type="button"
            className="linkbtn"
            onClick={() => {
              setEditing(false);
              onChange(undefined);
            }}
          >
            Keep the stored value
          </button>
        )}
      </p>
    </div>
  );
}
