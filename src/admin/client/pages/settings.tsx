/**
 * Settings and Services: every runtime setting from `GET /api/admin/settings`, one section at a
 * time beside an index with icons. Services holds what the server offers the app (AI,
 * transcription, the web editor, sharing, remote tasks); Settings holds how the server runs
 * (branding, sign-in, email, links, the team). Each section groups its settings into panels of
 * rows (label and description, then the control), with a footer naming when a change takes effect
 * and the setting's API name. Settings that depend on another show only when they apply.
 * Environment-locked fields, write-only secrets and a floating save bar.
 */
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { api } from "../api.ts";
import { useLoad } from "../hooks.ts";
import { useAdmin } from "../session.tsx";
import {
  Badge,
  Button,
  LockedField,
  SecretInput,
  Segmented,
  SelectField,
  State,
  Switch,
  TextField,
} from "../ui/controls.tsx";
import { Icon, type IconName } from "../ui/icons.tsx";
import { PageHeader } from "../ui/layout.tsx";
import { useToast } from "../ui/overlays.tsx";
import type { Scope } from "../../../manage/scopes.ts";
import { TeamSection } from "./admins.tsx";
import { Notice } from "./common.tsx";
import { AiSection, TranscriptionSection } from "./providers.tsx";
import { RemoteTasksSection } from "./remote-tasks.tsx";
import { WebEditorSection } from "./web-editor.tsx";
import type { SettingView } from "./types.ts";

// ---------- What each setting looks like ---------- //

/** One option of a setting chosen from a few. */
type Option = {
  value: string;
  label: string;
  description?: string;
  icon?: IconName;
};

type Kind =
  | { type: "text"; placeholder?: string; mono?: boolean }
  | { type: "url" }
  | { type: "select"; options: Option[] }
  | { type: "segmented"; options: Option[] }
  | { type: "choice"; options: Option[] }
  | { type: "switch" }
  | { type: "number"; min: number; max: number; unit: string }
  | { type: "list"; placeholder: string }
  | { type: "secret" };

/**
 * Labels and controls for each setting the server knows. `description` replaces the server's own
 * where the dashboard can say it better; unknown settings show as text with the server's words.
 */
const FIELDS: Record<
  string,
  { label: string; kind: Kind; description?: string }
> = {
  "server.name": {
    label: "Server name",
    kind: { type: "text", placeholder: "Cilica" },
  },
  "signup.policy": {
    label: "Who can sign up",
    description:
      "People who already have an account keep it whichever you choose.",
    kind: {
      type: "choice",
      options: [
        {
          value: "open",
          label: "Anyone",
          description: "Anyone with this server's address can make an account.",
          icon: "globe",
        },
        {
          value: "invite",
          label: "Invite only",
          description: "You create each account.",
          icon: "user-plus",
        },
        {
          value: "domains",
          label: "Allowed email domains",
          description: "Only addresses at the domains you list can sign up.",
          icon: "at-sign",
        },
        {
          value: "closed",
          label: "Closed",
          description: "Nobody new can sign up.",
          icon: "ban",
        },
      ],
    },
  },
  "signup.allowedDomains": {
    label: "Allowed email domains",
    description:
      "Press Enter or a comma after each domain. Subdomains aren't included.",
    kind: { type: "list", placeholder: "Add a domain" },
  },
  "auth.password": {
    label: "Email and password",
    description:
      "People sign in with their email address and a password they choose. The password also unlocks their notes on new devices; the server never sees it.",
    kind: { type: "switch" },
  },
  "auth.passwordMinLength": {
    label: "Shortest password",
    description:
      "The fewest characters a new password can have. Length matters more than anything else.",
    kind: { type: "number", min: 8, max: 128, unit: "characters" },
  },
  "auth.passwordCharacterTypes": {
    label: "Kinds of character",
    description:
      "How many of lowercase, uppercase, digits and symbols a new password must mix. 1 asks for none in particular.",
    kind: { type: "number", min: 1, max: 4, unit: "kinds" },
  },
  "auth.passwordBlockCommon": {
    label: "Refuse easy passwords",
    description:
      "Refuse widely used passwords, simple sequences and ones made from the person's email or name.",
    kind: { type: "switch" },
  },
  "auth.passwordAttempts": {
    label: "Sign-in attempts",
    description:
      "How many password attempts one account gets in 15 minutes before it has to wait.",
    kind: { type: "number", min: 3, max: 100, unit: "per 15 minutes" },
  },
  "email.transport": {
    label: "How email is sent",
    description:
      "Pick a service, or keep email in the log while you try the server out.",
    kind: {
      type: "segmented",
      options: [
        { value: "log", label: "Log only" },
        { value: "smtp", label: "SMTP" },
        { value: "resend", label: "Resend" },
        { value: "postmark", label: "Postmark" },
      ],
    },
  },
  "email.from": {
    label: "From address",
    description:
      "The sender people see. Use an address your provider has verified.",
    kind: { type: "text", placeholder: "Cilica <hello@example.com>" },
  },
  "email.smtpUrl": {
    label: "SMTP server",
    description: "The full address, including the user and password.",
    kind: { type: "secret" },
  },
  "email.apiKey": {
    label: "Email API key",
    description:
      "Create one in your provider's dashboard with permission to send.",
    kind: { type: "secret" },
  },
  "sharing.enabled": { label: "Sharing notes", kind: { type: "switch" } },
  "sharing.links": { label: "Shared links", kind: { type: "switch" } },
  "sharing.collaboration": {
    label: "Live presence and cursors",
    kind: { type: "switch" },
  },
  "sharing.inviteDays": {
    label: "Days an invite stays open",
    kind: { type: "number", min: 1, max: 90, unit: "days" },
  },
  "links.upgrade": { label: "Upgrade link", kind: { type: "url" } },
  "links.billing": { label: "Billing link", kind: { type: "url" } },
  "links.privacy": { label: "Privacy link", kind: { type: "url" } },
  "links.support": { label: "Support link", kind: { type: "url" } },
};

/** Reads a setting's current value: the unsaved draft if there is one, else the stored value. */
type ValueOf = (key: string) => unknown;

/**
 * Settings that only matter for some values of another, shown only then (like the app's own
 * settings). Anything not listed is always shown.
 */
const SHOWN_WHEN: Record<string, (value: ValueOf) => boolean> = {
  "signup.allowedDomains": (value) => value("signup.policy") === "domains",
  "email.from": (value) => value("email.transport") !== "log",
  "email.smtpUrl": (value) => value("email.transport") === "smtp",
  "email.apiKey": (value) =>
    value("email.transport") === "resend" ||
    value("email.transport") === "postmark",
  "sharing.links": (value) => value("sharing.enabled") === true,
  "sharing.collaboration": (value) => value("sharing.enabled") === true,
  "sharing.inviteDays": (value) => value("sharing.enabled") === true,
};

/** Settings drawn inside the chosen card of the setting they depend on, not as rows of their own. */
const NESTED_UNDER: Record<string, string> = {
  "signup.allowedDomains": "signup.policy",
};

/** Whether a setting applies, given the values around it. */
function shown(key: string, value: ValueOf): boolean {
  return SHOWN_WHEN[key]?.(value) ?? true;
}

// ---------- Sections ---------- //

/** One panel of a section: its settings in order, an optional heading, and a footer note. */
type Group = {
  title?: string;
  description?: string;
  keys: string[];
  note?: string;
};

/** The two pages built from sections. */
export type SectionPage = "settings" | "services";

/** Sections that draw themselves rather than listing settings. */
type Custom = "ai" | "transcription" | "webeditor" | "tasks" | "team";

/**
 * One entry in a page's section index. Groups list settings by key; a `custom` section draws its
 * own content. `scope` hides the section from roles without it; `writeScope` shows it read-only to
 * roles that can change other settings but not these.
 */
type Section = {
  id: string;
  page: SectionPage;
  title: string;
  icon: IconName;
  description: string;
  prefix?: string[];
  groups?: Group[];
  custom?: Custom;
  scope?: Scope;
  writeScope?: Scope;
};

/** Every section, in the order of each page's index. A page's first section opens by default. */
const SECTIONS: Section[] = [
  {
    id: "branding",
    page: "settings",
    title: "Name and branding",
    icon: "palette",
    description:
      "What people see when they sign in from the app, and in emails.",
    prefix: ["server."],
    groups: [
      {
        keys: ["server.name"],
        note: "Shown from the next time someone opens the app or gets an email.",
      },
    ],
  },
  {
    id: "signin",
    page: "settings",
    title: "Sign-up and sign-in",
    icon: "log-in",
    description:
      "Who can create an account here, and how people sign in. Admins always need a passkey or two-factor.",
    prefix: ["signup.", "auth."],
    groups: [
      {
        keys: ["signup.policy", "signup.allowedDomains"],
        note: "Applies to new sign-ups from the moment you save.",
      },
      {
        title: "Sign-in methods",
        description: "Turn on the ways people may sign in.",
        keys: ["auth.password"],
        note: "People already signed in stay signed in.",
      },
      {
        title: "Passwords",
        description:
          "Rules for new passwords. Browsers and the Cilica app check them where people choose a password, because the server never sees it.",
        keys: [
          "auth.passwordMinLength",
          "auth.passwordCharacterTypes",
          "auth.passwordBlockCommon",
          "auth.passwordAttempts",
        ],
        note: "New rules apply the next time someone chooses a password.",
      },
    ],
  },
  {
    id: "email",
    page: "settings",
    title: "Email",
    icon: "mail",
    description:
      "How the server sends invites, confirmations and password resets.",
    prefix: ["email."],
    // Whoever controls email controls password resets, so only owners change it
    writeScope: "admins:manage",
    groups: [
      {
        keys: [
          "email.transport",
          "email.from",
          "email.smtpUrl",
          "email.apiKey",
        ],
        note: "Takes effect from the next email the server sends.",
      },
    ],
  },
  {
    id: "webeditor",
    page: "services",
    title: "Web editor",
    icon: "app-window",
    description:
      "Cilica in the browser at /app, for people whose plan includes it. Notes stay end-to-end encrypted: browsers unlock with a password, a passkey or the recovery key.",
    custom: "webeditor",
  },
  {
    id: "sharing",
    page: "services",
    title: "Sharing",
    icon: "share",
    description:
      "Whether people can share notes with each other and by link. Shared notes stay end-to-end encrypted.",
    prefix: ["sharing."],
    groups: [
      {
        keys: [
          "sharing.enabled",
          "sharing.links",
          "sharing.collaboration",
          "sharing.inviteDays",
        ],
      },
    ],
  },
  {
    id: "transcription",
    page: "services",
    title: "Transcription",
    icon: "mic",
    description:
      "Audio passes through the server's memory to the provider and is never stored. The enabled default provider is where people's audio goes.",
    custom: "transcription",
  },
  {
    id: "ai",
    page: "services",
    title: "AI",
    icon: "bot",
    description:
      "Providers and the models people can use through the AI gateway, priced in credits against each plan's allowance. Requests and replies aren't stored.",
    custom: "ai",
  },
  {
    id: "tasks",
    page: "services",
    title: "Remote tasks",
    icon: "clock",
    description:
      "Scheduled tasks people let this server run while their devices sleep. The runner can't read a task's name, prompt or scope.",
    custom: "tasks",
    scope: "jobs:read",
  },
  {
    id: "links",
    page: "settings",
    title: "Operator links",
    icon: "ext",
    description:
      "Where the app's Upgrade, Billing, Privacy and Help buttons go.",
    prefix: ["links."],
    groups: [
      {
        keys: [
          "links.upgrade",
          "links.billing",
          "links.privacy",
          "links.support",
        ],
        note: "Leave a link empty to hide its button in the app.",
      },
    ],
  },
  {
    id: "team",
    page: "settings",
    title: "Team and roles",
    icon: "shield",
    description:
      "Who can open this dashboard and what each role may do. Changing a role ends that person's sessions.",
    custom: "team",
    scope: "admins:manage",
  },
];

/** The order sections appear in on each page. */
const ORDER: Record<SectionPage, string[]> = {
  services: ["ai", "transcription", "webeditor", "sharing", "tasks"],
  settings: ["branding", "signin", "email", "links", "team"],
};

/** What each page says under its title, for people who can and can't change it. */
const PAGE_COPY: Record<
  SectionPage,
  { title: string; writable: string; readOnly: string }
> = {
  services: {
    title: "Services",
    writable:
      "Everything this server offers the app: whether it's on, which provider does the work, and what it costs people.",
    readOnly:
      "What this server offers the app. Only Admin and Owner roles can change it.",
  },
  settings: {
    title: "Settings",
    writable: "Changes apply to everyone on this server as soon as you save.",
    readOnly:
      "You can read these settings. Only Admin and Owner roles can change them.",
  },
};

/** The section a setting belongs to. */
function sectionOf(key: string): Section | undefined {
  return SECTIONS.find((section) =>
    section.prefix?.some((prefix) => key.startsWith(prefix)),
  );
}

/** The section named in the address, or the page's first one. */
function sectionFromHash(sections: Section[]): string {
  const id = location.hash.slice(1);
  return sections.some((section) => section.id === id) ? id : sections[0]!.id;
}

/**
 * A section's panels holding the settings the server reported. Settings the section claims by
 * prefix but no group lists land in a last panel of their own, so nothing the server adds is lost.
 */
function panelsOf(
  section: Section,
  views: SettingView[],
): Array<Group & { views: SettingView[] }> {
  const byKey = new Map(views.map((view) => [view.key, view]));
  const listed = new Set(section.groups?.flatMap((group) => group.keys));
  const panels = (section.groups ?? []).map((group) => ({
    ...group,
    views: group.keys.flatMap((key) => byKey.get(key) ?? []),
  }));
  const rest = views.filter(
    (view) =>
      !listed.has(view.key) &&
      section.prefix?.some((prefix) => view.key.startsWith(prefix)),
  );
  if (rest.length)
    panels.push({ keys: rest.map((view) => view.key), views: rest });
  return panels.filter((panel) => panel.views.length);
}

/** The API name a panel's footer shows: the one key, or the shared prefix of several. */
function apiName(keys: string[]): string {
  if (keys.length === 1) return keys[0]!;
  const prefixes = new Set(keys.map((key) => key.split(".")[0]));
  return prefixes.size === 1 ? `${[...prefixes][0]}.*` : keys.join(", ");
}

/** A change waiting to be saved: the new value, or for a secret the text that replaces it. */
type Draft = Record<string, unknown>;

// ---------- Page ---------- //

/** Settings or Services: a section index with icons on the left, one section at a time beside it. */
export function SettingsPage({ page }: { page: SectionPage }) {
  const { access } = useAdmin();
  const sections = ORDER[page]
    .map((id) => SECTIONS.find((section) => section.id === id)!)
    .filter((section) => !section.scope || access.can(section.scope));
  const copy = PAGE_COPY[page];
  const toast = useToast();
  const settings = useLoad(
    () => api.get<{ settings: SettingView[] }>("/settings"),
    [],
  );
  const [draft, setDraft] = useState<Draft>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [section, setSection] = useState(() => sectionFromHash(sections));
  const [generation, setGeneration] = useState(0);
  const writable = access.can("settings:write");
  const changes = Object.keys(draft).length;
  const views = settings.data?.settings ?? [];

  // Leaving with unsaved changes asks first
  useEffect(() => {
    if (!changes) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [changes]);

  // Back and forward between sections follow the address
  useEffect(() => {
    const follow = () => setSection(sectionFromHash(sections));
    window.addEventListener("hashchange", follow);
    window.addEventListener("popstate", follow);
    return () => {
      window.removeEventListener("hashchange", follow);
      window.removeEventListener("popstate", follow);
    };
  });

  /** Opens a section and names it in the address. */
  const open = (id: string) => {
    setSection(id);
    history.replaceState(null, "", `#${id}`);
  };

  const change = (key: string, value: unknown, original: unknown) => {
    setErrors(({ [key]: _, ...rest }) => rest);
    setDraft(({ [key]: _, ...rest }) => {
      const next =
        JSON.stringify(value) === JSON.stringify(original)
          ? rest
          : { ...rest, [key]: value };
      // A setting hidden by this change no longer applies, so its draft goes too
      const valueOf: ValueOf = (other) =>
        other in next
          ? next[other]
          : views.find((view) => view.key === other)?.value;
      return Object.fromEntries(
        Object.entries(next).filter(([other]) => shown(other, valueOf)),
      );
    });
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
    const firstFailed = Object.keys(failed)[0];
    if (firstFailed) {
      toast({
        title: `Couldn't save ${Object.keys(failed).length} of ${changes} changes`,
        detail: "Each one says what went wrong.",
        tone: "danger",
      });
      // Open the section holding the first failure and focus it
      const target = sectionOf(firstFailed);
      if (target?.page === page) open(target.id);
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>("[aria-invalid='true']")?.focus(),
      );
    } else
      toast({
        title: saved === 1 ? "Saved 1 change." : `Saved ${saved} changes.`,
        detail: "It applies to everyone on this server now.",
      });
  };

  if (settings.error && !settings.data)
    return (
      <div className="page settings-page">
        <PageHeader title={copy.title} />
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

  const valueOf: ValueOf = (key) =>
    key in draft ? draft[key] : views.find((view) => view.key === key)?.value;
  const current =
    sections.find((entry) => entry.id === section) ?? sections[0]!;
  const panels = current.prefix ? panelsOf(current, views) : [];
  /** Whether a section holds unsaved changes or errors, for its marker in the index. */
  const marker = (entry: Section): "error" | "unsaved" | null => {
    const keys = (record: Record<string, unknown>) =>
      Object.keys(record).some((key) => sectionOf(key)?.id === entry.id);
    if (keys(errors)) return "error";
    if (keys(draft)) return "unsaved";
    return null;
  };
  /** Whether this role may change a setting, by the page and its section. */
  const writableKey = (key: string) => {
    const scope = sectionOf(key)?.writeScope;
    return writable && (!scope || access.can(scope));
  };
  /** Draws one setting with everything it needs from the page. */
  const row = (view: SettingView, nested?: ReactNode) => (
    <SettingRow
      key={view.key}
      view={view}
      draft={draft}
      error={errors[view.key]}
      readOnly={!writableKey(view.key)}
      valueOf={valueOf}
      onOpen={open}
      nested={nested}
      onChange={(value) =>
        change(view.key, value, view.secret ? undefined : view.value)
      }
    />
  );

  return (
    <div className="page settings-page">
      <PageHeader
        title={copy.title}
        sub={writable ? copy.writable : copy.readOnly}
      />
      <div className="settings-layout">
        <nav className="settings-index" aria-label={`${copy.title} sections`}>
          {sections.map((entry) => {
            const mark = marker(entry);
            return (
              <a
                key={entry.id}
                href={`#${entry.id}`}
                className="settings-tab"
                aria-current={entry.id === current.id ? "page" : undefined}
                onClick={(event) => {
                  event.preventDefault();
                  open(entry.id);
                }}
              >
                <Icon name={entry.icon} />
                <span className="lbl-t">{entry.title}</span>
                {mark && (
                  <span
                    className={`settings-mark settings-mark-${mark}`}
                    role="img"
                    aria-label={
                      mark === "error" ? "Couldn't save" : "Unsaved changes"
                    }
                  />
                )}
              </a>
            );
          })}
        </nav>
        <div className="settings-body">
          <section
            className="sgroup"
            key={`${current.id}-${generation}`}
            aria-labelledby="settings-section-title"
          >
            <h2 id="settings-section-title">{current.title}</h2>
            <p>{current.description}</p>
            {current.custom === "transcription" ? (
              <TranscriptionSection writable={writable} />
            ) : current.custom === "ai" ? (
              <AiSection writable={writable} />
            ) : current.custom === "webeditor" ? (
              <WebEditorSection writable={writable} />
            ) : current.custom === "tasks" ? (
              <RemoteTasksSection />
            ) : current.custom === "team" ? (
              <TeamSection />
            ) : !settings.data ? (
              <div className="panel spanel">
                <div className="srow">
                  <div className="sk w-l" />
                </div>
                <div className="srow">
                  <div className="sk w-m" />
                </div>
              </div>
            ) : panels.length ? (
              <div className="spanels">
                {panels.map((panel) => (
                  <SettingsPanel
                    key={panel.keys.join()}
                    panel={panel}
                    valueOf={valueOf}
                    row={row}
                  />
                ))}
              </div>
            ) : (
              <State icon="info" title="Nothing to set here">
                This server doesn't have any settings in this section.
              </State>
            )}
          </section>
          {changes > 0 && (
            <div className="savebar" role="region" aria-label="Unsaved changes">
              <span className="settings-mark" aria-hidden="true" />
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
                    setGeneration((value) => value + 1);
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

// ---------- Panels and rows ---------- //

/**
 * One panel of settings: an optional heading, its rows (a setting nested under another is drawn
 * inside that one), and a footer with when changes apply and the API name.
 */
function SettingsPanel({
  panel,
  valueOf,
  row,
}: {
  panel: Group & { views: SettingView[] };
  valueOf: ValueOf;
  row(view: SettingView, nested?: ReactNode): ReactNode;
}) {
  const visible = panel.views.filter((view) => shown(view.key, valueOf));
  const top = visible.filter((view) => !NESTED_UNDER[view.key]);
  const api = apiName(panel.views.map((view) => view.key));
  return (
    <div className="panel spanel">
      {panel.title && (
        <div className="spanel-head">
          <h3>{panel.title}</h3>
          {panel.description && <p>{panel.description}</p>}
        </div>
      )}
      {top.map((view) =>
        row(
          view,
          visible
            .filter((other) => NESTED_UNDER[other.key] === view.key)
            .map((other) => row(other)),
        ),
      )}
      <div className="spanel-foot">
        <span>{panel.note}</span>
        <code
          title={`Also available as PUT /api/admin/settings/${panel.views[0]!.key}`}
        >
          {api}
        </code>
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
  valueOf,
  nested,
  onOpen,
  onChange,
}: {
  view: SettingView;
  draft: Draft;
  error?: string;
  readOnly: boolean;
  valueOf: ValueOf;
  nested?: ReactNode;
  onOpen(section: string): void;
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
  const kind = field.kind.type;
  const wide = !view.lockedBy && kind === "choice";
  let control: ReactNode;

  if (view.lockedBy) {
    control = (
      <LockedField
        labelledBy={labelId}
        variable={view.lockedBy}
        mono={
          kind === "secret" ||
          kind === "url" ||
          (field.kind.type === "text" && field.kind.mono)
        }
        value={
          kind === "secret"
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
  } else if (field.kind.type === "choice") {
    control = (
      <ChoiceCards
        labelledBy={labelId}
        options={field.kind.options}
        value={String(value)}
        disabled={readOnly}
        onChange={onChange}
        nested={nested}
      />
    );
  } else if (field.kind.type === "segmented") {
    control = (
      <Segmented
        label={field.label}
        options={field.kind.options}
        value={String(value)}
        disabled={readOnly}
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
  } else if (field.kind.type === "number") {
    control = (
      <NumberField
        id={inputId}
        value={value}
        min={field.kind.min}
        max={field.kind.max}
        unit={field.kind.unit}
        readOnly={readOnly}
        invalid={!!error}
        onChange={onChange}
      />
    );
  } else if (field.kind.type === "list") {
    control = (
      <ChipsField
        id={inputId}
        value={Array.isArray(value) ? value.map(String) : []}
        placeholder={field.kind.placeholder}
        readOnly={readOnly}
        invalid={!!error}
        onChange={onChange}
      />
    );
  } else if (field.kind.type === "url") {
    control = (
      <UrlField
        id={inputId}
        value={String(value ?? "")}
        readOnly={readOnly}
        invalid={!!error}
        onChange={onChange}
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

  // Email written to the log reaches nobody
  const notice =
    view.key === "email.transport" && value === "log" ? (
      <Notice tone="info" icon="info">
        Nothing is sent. Each email is written to the server log, so invites and
        password resets won't reach anyone.
      </Notice>
    ) : null;

  const labelled =
    kind === "switch" ||
    kind === "secret" ||
    kind === "choice" ||
    kind === "segmented" ||
    view.lockedBy;

  return (
    <div
      className={`srow srow-${view.lockedBy ? "locked" : kind} ${wide ? "srow-wide" : ""}`.trim()}
    >
      <div className="srow-text">
        <div className="lbl-row">
          {labelled ? (
            <span className="lbl" id={labelId}>
              {field.label}
            </span>
          ) : (
            <label className="lbl" id={labelId} htmlFor={inputId}>
              {field.label}
            </label>
          )}
          {view.lockedBy && (
            <Badge tone="neutral" icon="lock" inline>
              Set by environment
            </Badge>
          )}
          {changed && !view.secret && (
            <Badge tone="warning" icon="warn" inline>
              Unsaved
            </Badge>
          )}
        </div>
        <div className="d">{field.description ?? view.description}</div>
      </div>
      <div className="srow-control">
        {control}
        {error && (
          <p className="help help-error" role="alert">
            <Icon name="alert" />
            {error}
          </p>
        )}
      </div>
      {notice}
      {view.lockedBy && nested}
    </div>
  );
}

/** A value as words, for locked fields. */
function display(kind: Kind, value: unknown): string {
  if (
    kind.type === "select" ||
    kind.type === "segmented" ||
    kind.type === "choice"
  )
    return (
      kind.options.find((option) => option.value === value)?.label ??
      String(value)
    );
  if (kind.type === "switch") return value ? "On" : "Off";
  if (kind.type === "number") return `${value} ${kind.unit}`;
  if (Array.isArray(value)) return value.join(", ") || "None";
  return String(value ?? "") || "Not set";
}

// ---------- Controls ---------- //

/**
 * One of a few options that each need a sentence: cards in a radio group. Arrow keys move the
 * choice; the chosen card holds the settings that only apply to it.
 */
function ChoiceCards({
  labelledBy,
  options,
  value,
  disabled,
  nested,
  onChange,
}: {
  labelledBy: string;
  options: Option[];
  value: string;
  disabled: boolean;
  nested?: ReactNode;
  onChange(value: string): void;
}) {
  const group = useRef<HTMLDivElement>(null);
  const known = options.some((option) => option.value === value);
  const hasNested = Array.isArray(nested) ? nested.length > 0 : !!nested;

  /** Moves the choice with the arrow keys, as a radio group does. */
  const move = (event: KeyboardEvent, index: number) => {
    const step =
      event.key === "ArrowDown" || event.key === "ArrowRight"
        ? 1
        : event.key === "ArrowUp" || event.key === "ArrowLeft"
          ? -1
          : 0;
    if (!step || disabled) return;
    event.preventDefault();
    const next = options[(index + step + options.length) % options.length]!;
    onChange(next.value);
    group.current
      ?.querySelector<HTMLElement>(`[data-value="${next.value}"]`)
      ?.focus();
  };

  return (
    <div className="choice-wrap">
      <div
        className="choices"
        role="radiogroup"
        aria-labelledby={labelledBy}
        ref={group}
      >
        {options.map((option, index) => {
          const on = option.value === value;
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={on}
              data-value={option.value}
              tabIndex={on || (!known && index === 0) ? 0 : -1}
              disabled={disabled}
              className="choice"
              onClick={() => onChange(option.value)}
              onKeyDown={(event) => move(event, index)}
            >
              {option.icon && <Icon name={option.icon} />}
              <span className="choice-text">
                <span className="choice-t">{option.label}</span>
                {option.description && (
                  <span className="choice-d">{option.description}</span>
                )}
              </span>
              <span className="radio" aria-hidden="true" />
            </button>
          );
        })}
      </div>
      {hasNested && <div className="choice-reveal">{nested}</div>}
    </div>
  );
}

/** A whole number with a stepper and its unit inside the field. */
function NumberField({
  id,
  value,
  min,
  max,
  unit,
  readOnly,
  invalid,
  onChange,
}: {
  id: string;
  value: unknown;
  min: number;
  max: number;
  unit: string;
  readOnly: boolean;
  invalid: boolean;
  onChange(value: number | ""): void;
}) {
  const number = typeof value === "number" ? value : Number(value) || min;
  const step = (by: number) =>
    onChange(Math.min(max, Math.max(min, number + by)));
  return (
    <div
      className={`field field-number ${invalid ? "field-error" : ""}`.trim()}
    >
      <button
        type="button"
        className="field-step"
        aria-label="Fewer"
        disabled={readOnly || number <= min}
        onClick={() => step(-1)}
      >
        <Icon name="minus" />
      </button>
      <input
        id={id}
        type="text"
        inputMode="numeric"
        readOnly={readOnly}
        aria-invalid={invalid || undefined}
        value={String(value ?? "")}
        onChange={(event) => {
          const text = event.target.value.replace(/\D/g, "");
          onChange(text === "" ? "" : Number(text));
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowUp") step(1);
          if (event.key === "ArrowDown") step(-1);
        }}
      />
      <button
        type="button"
        className="field-step"
        aria-label="More"
        disabled={readOnly || number >= max}
        onClick={() => step(1)}
      >
        <Icon name="plus" />
      </button>
      <span className="field-addon field-addon-end">{unit}</span>
    </div>
  );
}

/** A web address with `https://` shown before it, so people type only the rest. */
function UrlField({
  id,
  value,
  readOnly,
  invalid,
  onChange,
}: {
  id: string;
  value: string;
  readOnly: boolean;
  invalid: boolean;
  onChange(value: string): void;
}) {
  // Another scheme (http:// on a local server) shows in full with no prefix
  const secure = value === "" || value.startsWith("https://");
  return (
    <div className={`field field-mono ${invalid ? "field-error" : ""}`.trim()}>
      {secure && <span className="field-addon">https://</span>}
      <input
        id={id}
        type="text"
        inputMode="url"
        readOnly={readOnly}
        spellCheck={false}
        aria-invalid={invalid || undefined}
        placeholder="example.com/help"
        value={secure ? value.slice("https://".length) : value}
        onChange={(event) => {
          const text = event.target.value.trim();
          onChange(
            text === "" || /^[a-z][a-z0-9+.-]*:\/\//i.test(text)
              ? text
              : `https://${text}`,
          );
        }}
      />
    </div>
  );
}

/** Whether text looks like a domain name, such as example.com. */
function isDomain(text: string): boolean {
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(text);
}

/** A list of domains as removable tags, added with Enter, a comma or a space. */
function ChipsField({
  id,
  value,
  placeholder,
  readOnly,
  invalid,
  onChange,
}: {
  id: string;
  value: string[];
  placeholder: string;
  readOnly: boolean;
  invalid: boolean;
  onChange(value: string[]): void;
}) {
  const [text, setText] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const bad = value.filter((item) => !isDomain(item));

  /** Adds whatever is typed, split on commas and spaces, leaving out repeats. */
  const commit = (raw: string) => {
    const added = raw
      .split(/[\s,]+/)
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part && !value.includes(part));
    setText("");
    if (added.length) onChange([...value, ...added]);
  };

  return (
    <div>
      <div
        className={`field field-chips ${invalid || bad.length ? "field-error" : ""}`.trim()}
        onClick={() => input.current?.focus()}
      >
        {value.map((item) => (
          <span
            key={item}
            className={`chip ${isDomain(item) ? "" : "chip-error"}`.trim()}
          >
            {item}
            {!readOnly && (
              <button
                type="button"
                aria-label={`Remove ${item}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onChange(value.filter((other) => other !== item));
                }}
              >
                <Icon name="x" />
              </button>
            )}
          </span>
        ))}
        {!readOnly && (
          <input
            id={id}
            ref={input}
            value={text}
            placeholder={value.length ? "" : placeholder}
            aria-invalid={invalid || bad.length > 0 || undefined}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              const next = event.target.value;
              if (/[\s,]$/.test(next)) commit(next);
              else setText(next);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commit(text);
              } else if (event.key === "Backspace" && !text && value.length)
                onChange(value.slice(0, -1));
            }}
            onBlur={() => commit(text)}
          />
        )}
      </div>
      {bad.length > 0 && (
        <p className="help help-error" role="alert">
          <Icon name="alert" />
          {`"${bad[0]}" isn't a domain. Use the full domain, such as example.com.`}
        </p>
      )}
    </div>
  );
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
      <div className="secret-card" role="group" aria-labelledby={labelledBy}>
        <Icon name="key" />
        <div className="secret-card-text">
          <span className="v">{`••••••••${hint ?? ""}`}</span>
          <span className="m">
            Stored and encrypted at rest. Never shown again.
          </span>
        </div>
        {!readOnly && (
          <Button size="sm" onClick={() => setEditing(true)}>
            Replace
          </Button>
        )}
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
            <Badge tone="warning" icon="warn" inline>
              Unsaved
            </Badge>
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
