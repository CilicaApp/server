/**
 * The ⌘K jump palette, modelled on the app's command palette: a 52px input on an opaque sheet near
 * the top of the window, grouped rows with an icon, the matched characters in bold, a status badge
 * and the ID in mono, and a footer of key hints. With nothing typed it shows recent jumps, the pages
 * and a few actions. Scope chips (Tab to cycle) narrow it to one kind of result.
 */
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { PageDefinition, PageId } from "../access.ts";
import { api, messageOf, withQuery } from "./api.ts";
import { useDebounced } from "./hooks.ts";
import type {
  AccountRow,
  OrganizationRow,
  ServiceAccount,
  Webhook,
} from "./pages/types.ts";
import { navigate } from "../../web/client/router.ts";
import { useAdmin } from "./session.tsx";
import type { Tone } from "./ui/controls.tsx";
import { Icon, type IconName } from "./ui/icons.tsx";

/** The modifier key's cap: ⌘ on Apple devices, Ctrl elsewhere. */
export const MOD_KEY = /Mac|iPhone|iPad/.test(navigator.userAgent)
  ? "⌘"
  : "Ctrl";

// ---------- Results ---------- //

/** Result groups, in the order they're shown. */
const GROUPS = [
  "Recent",
  "Pages",
  "Accounts",
  "Organisations",
  "API keys",
  "Webhooks",
  "Actions",
] as const;
type Group = (typeof GROUPS)[number];

/** One row in the palette. */
export interface PaletteResult {
  /** Unique across the palette. */
  key: string;
  group: Group;
  icon: IconName;
  label: string;
  /** A second, quieter line (a name, a description). */
  sub?: string;
  /** An ID or prefix, shown in mono on the right. */
  mono?: string;
  badge?: { tone: Tone; text: string };
  /** Plain text on the right when there's no ID (a page's group). */
  hint?: string;
  /** Where the row goes, or what it does. */
  path?: string;
  run?: () => void;
}

/** An action offered in the palette, given by the shell. */
export interface PaletteAction {
  key: string;
  label: string;
  icon: IconName;
  keywords: string;
  run(): void;
}

/** Narrows the palette to one kind of result. */
type Scope = "all" | "pages" | "accounts" | "organisations" | "integrations";

const SCOPE_LABELS: Record<Scope, string> = {
  all: "Everything",
  pages: "Pages",
  accounts: "Accounts",
  organisations: "Organisations",
  integrations: "Keys and webhooks",
};

/** Words that also find a page, so "webhooks" finds Developers. */
const PAGE_KEYWORDS: Record<PageId, string> = {
  home: "overview dashboard summary inbox needs attention",
  people: "accounts users members customers invites",
  organizations: "organisations orgs teams workspaces seats",
  moderation: "sharing shares links revoke shared notes",
  plans: "billing pricing entitlements limits add-ons",
  services: "ai models providers transcription web editor remote tasks sharing",
  developers: "api keys service accounts webhooks deliveries integrations",
  settings: "configuration branding sign-in email links admins roles team",
  insights: "usage metering quota storage transcription minutes ai credits",
  activity: "audit log history who changed jobs queue failed retries",
  system: "health status services version database nodes topology",
};

/** Every word of `query` appears in `text` (case-insensitive). */
function matches(text: string, query: string): boolean {
  const hay = text.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => hay.includes(word));
}

/**
 * Every word of `query` appears in a page's title, or starts one of its group's or keywords' words,
 * so "web" finds Integrations through "webhooks" but "mar" doesn't find Overview through "summary".
 */
function pageMatches(page: PageDefinition, query: string): boolean {
  const title = page.title.toLowerCase();
  const words = `${page.group ?? ""} ${PAGE_KEYWORDS[page.id]}`
    .toLowerCase()
    .split(/\s+/);
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every(
      (word) => title.includes(word) || words.some((w) => w.startsWith(word)),
    );
}

/**
 * How an ID is shown on the right. UUIDv7s share their first characters (they start with the time),
 * so only the end is shown unless the query is part of the ID, when it's shown in full.
 */
function shortId(id: string, query: string): string {
  if (query && id.toLowerCase().includes(query.toLowerCase())) return id;
  return /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(id) ? `…${id.slice(-8)}` : id;
}

/** Results whose label starts with the query come first; the rest keep their order. */
function byPrefix(results: PaletteResult[], query: string): PaletteResult[] {
  const q = query.toLowerCase();
  const starts = (r: PaletteResult) =>
    r.label.toLowerCase().startsWith(q) ? 0 : 1;
  return [...results].sort((a, b) => starts(a) - starts(b));
}

// ---------- Recent jumps ---------- //

/**
 * The last few places opened from the palette, kept for this tab only (session storage), so an
 * admin's recent accounts don't outlive the browser tab on a shared machine.
 */
class RecentJumps {
  static readonly #key = "cilica-admin.palette-recent";
  static readonly #limit = 5;

  /** The recent jumps, newest first. Empty when storage is off. */
  static read(): PaletteResult[] {
    try {
      const raw = sessionStorage.getItem(this.#key);
      const list = raw ? (JSON.parse(raw) as PaletteResult[]) : [];
      return Array.isArray(list)
        ? list.filter((r) => typeof r.path === "string")
        : [];
    } catch {
      return [];
    }
  }

  /** Puts a result that has a path at the front. */
  static remember(result: PaletteResult): void {
    if (!result.path) return;
    const kept: PaletteResult = {
      key: `recent:${result.path}`,
      group: "Recent",
      icon: result.icon,
      label: result.label,
      sub: result.sub,
      mono: result.mono,
      path: result.path,
    };
    const list = [kept, ...this.read().filter((r) => r.path !== result.path)];
    try {
      sessionStorage.setItem(
        this.#key,
        JSON.stringify(list.slice(0, this.#limit)),
      );
    } catch {
      // Storage can be off; the palette works without recents
    }
  }
}

// ---------- Searching ---------- //

/** What the server-backed groups know for the current query. */
interface Found {
  results: PaletteResult[];
  loading: boolean;
  /** Groups that couldn't be searched, with why. */
  failed: Array<{ group: Group; message: string }>;
}

/** Lists that are small enough to load once per opening and filter here. */
interface Lists {
  organizations: OrganizationRow[] | null;
  serviceAccounts: ServiceAccount[] | null;
  webhooks: Webhook[] | null;
}

/**
 * Searches accounts on the server (debounced) and filters organisations, API keys and webhooks
 * from lists loaded the first time something is typed.
 */
function useFound(query: string, scope: Scope): Found {
  const { access } = useAdmin();
  const settled = useDebounced(query, 160);
  const [accounts, setAccounts] = useState<{
    query: string;
    rows: AccountRow[];
    error: string | null;
  } | null>(null);
  const [lists, setLists] = useState<Lists>({
    organizations: null,
    serviceAccounts: null,
    webhooks: null,
  });
  const [listErrors, setListErrors] = useState<Partial<Record<Group, string>>>(
    {},
  );
  const wants = (s: Scope) => scope === "all" || scope === s;
  const canAccounts = access.can("accounts:read");
  const canOrgs = access.can("organizations:read");
  const canKeys = access.can("service-accounts:manage");
  const canHooks = access.can("webhooks:manage");

  // Accounts: the server searches email, name and ID
  useEffect(() => {
    if (!canAccounts || !wants("accounts") || settled.length < 2) return;
    let current = true;
    api
      .get<{ accounts: AccountRow[] }>(
        withQuery("/accounts", {
          search: settled,
          limit: scope === "accounts" ? 20 : 6,
        }),
      )
      .then(
        (data) =>
          current &&
          setAccounts({ query: settled, rows: data.accounts, error: null }),
        (error) =>
          current &&
          setAccounts({ query: settled, rows: [], error: messageOf(error) }),
      );
    return () => {
      current = false;
    };
  }, [settled, scope, canAccounts]);

  // The short lists load once, the first time they're needed
  const typed = query.length > 0;
  useEffect(() => {
    if (!typed) return;
    const load = <K extends keyof Lists>(
      key: K,
      group: Group,
      allowed: boolean,
      fetch: () => Promise<NonNullable<Lists[K]>>,
    ) => {
      if (!allowed || lists[key] !== null || listErrors[group]) return;
      fetch().then(
        (rows) => setLists((now) => ({ ...now, [key]: rows })),
        (error) =>
          setListErrors((now) => ({ ...now, [group]: messageOf(error) })),
      );
    };
    if (wants("organisations"))
      load("organizations", "Organisations", canOrgs, () =>
        api
          .get<{ organizations: OrganizationRow[] }>(
            withQuery("/organizations", { limit: 200 }),
          )
          .then((data) => data.organizations),
      );
    if (wants("integrations")) {
      load("serviceAccounts", "API keys", canKeys, () =>
        api
          .get<{ serviceAccounts: ServiceAccount[] }>("/service-accounts")
          .then((data) => data.serviceAccounts),
      );
      load("webhooks", "Webhooks", canHooks, () =>
        api
          .get<{ webhooks: Webhook[] }>("/webhooks")
          .then((data) => data.webhooks),
      );
    }
  }, [typed, scope, lists, listErrors, canOrgs, canKeys, canHooks]);

  // Build the rows
  const q = query.trim();
  const results: PaletteResult[] = [];
  const failed: Found["failed"] = [];
  let loading = false;
  if (q.length >= 2 && canAccounts && wants("accounts")) {
    const fresh = accounts?.query === settled && settled === q;
    if (!fresh) loading = true;
    if (accounts?.error && fresh)
      failed.push({ group: "Accounts", message: accounts.error });
    // Keep the last rows on screen while the next search runs, so the list doesn't flicker
    for (const account of accounts?.rows ?? [])
      results.push({
        key: `account:${account.id}`,
        group: "Accounts",
        icon: "users",
        label: account.email,
        sub: account.name || undefined,
        mono: account.id,
        badge: account.suspended
          ? { tone: "danger", text: "Suspended" }
          : !account.emailVerified
            ? { tone: "info", text: "Unverified" }
            : undefined,
        path: `/admin/people/${account.id}`,
      });
  }
  if (q && canOrgs && wants("organisations")) {
    if (lists.organizations === null && !listErrors.Organisations)
      loading = true;
    if (listErrors.Organisations)
      failed.push({
        group: "Organisations",
        message: listErrors.Organisations,
      });
    const orgs = (lists.organizations ?? []).filter((org) =>
      matches(`${org.name} ${org.slug} ${org.id}`, q),
    );
    for (const org of orgs.slice(0, scope === "organisations" ? 20 : 6))
      results.push({
        key: `org:${org.id}`,
        group: "Organisations",
        icon: "org",
        label: org.name,
        sub: org.slug,
        mono: org.id,
        path: `/admin/organisations/${org.id}`,
      });
  }
  if (q && wants("integrations")) {
    if (canKeys) {
      if (lists.serviceAccounts === null && !listErrors["API keys"])
        loading = true;
      if (listErrors["API keys"])
        failed.push({ group: "API keys", message: listErrors["API keys"] });
      for (const account of lists.serviceAccounts ?? []) {
        const live = account.keys.filter((key) => !key.revokedAt);
        const text = `${account.name} ${account.description ?? ""} ${account.id} ${live.map((key) => `${key.prefix} ${key.id}`).join(" ")}`;
        if (!matches(text, q)) continue;
        const prefix = live.find((key) => matches(key.prefix, q))?.prefix;
        results.push({
          key: `service:${account.id}`,
          group: "API keys",
          icon: "key",
          label: account.name,
          sub:
            live.length === 0
              ? "No live keys"
              : live.length === 1
                ? `1 live key · ${live[0]!.prefix}…`
                : `${live.length} live keys`,
          mono: prefix ? `${prefix}…` : undefined,
          badge: account.disabledAt
            ? { tone: "neutral", text: "Disabled" }
            : undefined,
          path: "/admin/developers?tab=service-accounts",
        });
      }
    }
    if (canHooks) {
      if (lists.webhooks === null && !listErrors.Webhooks) loading = true;
      if (listErrors.Webhooks)
        failed.push({ group: "Webhooks", message: listErrors.Webhooks });
      for (const hook of (lists.webhooks ?? []).filter((hook) =>
        matches(
          `${hook.url} ${hook.description} ${hook.id} ${hook.events.join(" ")}`,
          q,
        ),
      ))
        results.push({
          key: `webhook:${hook.id}`,
          group: "Webhooks",
          icon: "send",
          label: hook.url,
          sub: hook.description || undefined,
          mono: hook.id,
          badge: hook.disabledAt
            ? { tone: "neutral", text: "Paused" }
            : undefined,
          path: withQuery("/admin/developers", {
            tab: "webhooks",
            webhook: hook.id,
          }),
        });
    }
  }
  return { results, loading, failed };
}

// ---------- Palette ---------- //

/** ⌘K: jump to a page, an account, an organisation, an API key or a webhook, or run an action. */
export function JumpPalette({
  onClose,
  current,
  pageIcons,
  actions,
}: {
  onClose(): void;
  /** The open page, marked in the Pages group. */
  current: PageId;
  pageIcons: Record<PageId, IconName>;
  actions: PaletteAction[];
}) {
  const { access } = useAdmin();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const listId = useId();
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<Scope>("all");
  const [active, setActive] = useState(0);
  const q = query.trim();
  const found = useFound(q, scope);

  // Open as a modal so the page behind is inert, and close before React removes it so focus goes
  // back to what opened it
  useLayoutEffect(() => {
    const node = dialog.current;
    if (node && !node.open) node.showModal();
    input.current?.focus();
    return () => node?.close();
  }, []);

  // The scopes this role has something in
  const scopes = useMemo<Scope[]>(() => {
    const out: Scope[] = ["all", "pages"];
    if (access.can("accounts:read")) out.push("accounts");
    if (access.can("organizations:read")) out.push("organisations");
    if (access.can("service-accounts:manage") || access.can("webhooks:manage"))
      out.push("integrations");
    return out;
  }, [access]);

  // Pages and actions match here, at once
  const local = useMemo<PaletteResult[]>(() => {
    const pages = access
      .pages()
      .filter((page: PageDefinition) => !q || pageMatches(page, q))
      .map<PaletteResult>((page) => ({
        key: `page:${page.id}`,
        group: "Pages",
        icon: pageIcons[page.id],
        label: page.title,
        hint: page.id === current ? "Current page" : (page.group ?? undefined),
        path: page.path,
      }));
    const shownActions =
      scope === "all"
        ? actions
            .filter(
              (action) =>
                !q || matches(`${action.label} ${action.keywords}`, q),
            )
            .map<PaletteResult>((action) => ({
              key: `action:${action.key}`,
              group: "Actions",
              icon: action.icon,
              label: action.label,
              run: action.run,
            }))
        : [];
    const recent = !q && scope === "all" ? RecentJumps.read() : [];
    return [
      ...recent,
      ...(scope === "all" || scope === "pages" ? byPrefix(pages, q) : []),
      ...shownActions,
    ];
  }, [access, q, scope, current, pageIcons, actions]);

  // Everything, grouped in a fixed order
  const results = useMemo(() => {
    const all = [...local, ...found.results];
    return GROUPS.flatMap((group) => all.filter((r) => r.group === group));
  }, [local, found.results]);
  useEffect(() => setActive(0), [q, scope]);
  const activeIndex = Math.min(active, Math.max(results.length - 1, 0));

  // Keep the active row in view as the arrows move it
  useEffect(() => {
    list.current
      ?.querySelector(`[data-index="${activeIndex}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  /** Opens a result: in this tab, or a new one with ⌘ / Ctrl. */
  const open = (result: PaletteResult | undefined, newTab = false) => {
    if (!result) return;
    if (result.run) {
      onClose();
      requestAnimationFrame(() => result.run?.());
      return;
    }
    if (!result.path) return;
    RecentJumps.remember(result);
    if (newTab) {
      window.open(result.path, "_blank", "noopener");
      return;
    }
    onClose();
    navigate(result.path);
  };

  const keys = (event: KeyboardEvent<HTMLInputElement>) => {
    const count = results.length;
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp": {
        event.preventDefault();
        if (!count) return;
        const step = event.key === "ArrowDown" ? 1 : count - 1;
        setActive((activeIndex + step) % count);
        return;
      }
      case "Home":
      case "End":
        if (!count || event.shiftKey) return;
        event.preventDefault();
        setActive(event.key === "Home" ? 0 : count - 1);
        return;
      case "Enter":
        event.preventDefault();
        open(results[activeIndex], event.metaKey || event.ctrlKey);
        return;
      case "Tab": {
        if (scopes.length < 2) return;
        event.preventDefault();
        const at = scopes.indexOf(scope);
        const next = event.shiftKey ? at - 1 + scopes.length : at + 1;
        setScope(scopes[next % scopes.length]!);
        return;
      }
      case "Backspace":
        // Backspace in an empty field steps back out of a scope
        if (!query && scope !== "all") {
          event.preventDefault();
          setScope("all");
        }
        return;
    }
  };

  // What to say when there are no rows
  const minimum = scope === "accounts" && q.length < 2;
  let note: ReactNode = null;
  if (results.length === 0) {
    if (found.loading) note = "Searching…";
    else if (minimum)
      note = "Type at least two characters of an email, a name or an ID.";
    else if (q)
      note = (
        <>
          Nothing matches “{q}”
          {scope !== "all" ? ` in ${SCOPE_LABELS[scope].toLowerCase()}` : ""}.
          Check the spelling, or search by ID.
        </>
      );
    else note = "Type an email, a name, an ID or a page.";
  }

  let index = -1;
  return (
    <dialog
      ref={dialog}
      className="dialog-host palette-host"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        // A click on the backdrop closes
        if (event.target === dialog.current) onClose();
      }}
    >
      <div className="palette dialog-in">
        <h2 id={titleId} className="sr-only">
          Jump to
        </h2>
        <div className="palette-input">
          <Icon name="search" />
          <input
            ref={input}
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            aria-controls={listId}
            aria-activedescendant={
              results.length ? `${listId}-${activeIndex}` : undefined
            }
            aria-label="Search accounts, organisations, keys, webhooks and pages"
            placeholder={
              scope === "all"
                ? "Search by email, name, ID or page"
                : `Search ${SCOPE_LABELS[scope].toLowerCase()}`
            }
            spellCheck={false}
            autoComplete="off"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={keys}
          />
          {found.loading && <span className="spin" aria-hidden="true" />}
          <span className="kbd">Esc</span>
        </div>
        {scopes.length > 1 && (
          <div className="palette-scopes" role="group" aria-label="Search in">
            {scopes.map((option) => (
              <button
                key={option}
                type="button"
                className={`fchip ${option === scope ? "on" : ""}`.trim()}
                aria-pressed={option === scope}
                // Keep focus in the search field
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setScope(option)}
              >
                {SCOPE_LABELS[option]}
              </button>
            ))}
          </div>
        )}
        <div
          ref={list}
          className="palette-list"
          id={listId}
          role="listbox"
          aria-label="Results"
        >
          {note && (
            <div className="palette-note" role="status">
              {note}
            </div>
          )}
          {found.failed.map((failure) => (
            <div
              key={failure.group}
              className="palette-note palette-failed"
              role="alert"
            >
              <Icon name="alert" />
              <span>
                Couldn’t search {failure.group.toLowerCase()}. {failure.message}
              </span>
            </div>
          ))}
          {GROUPS.map((group) => {
            const rows = results.filter((r) => r.group === group);
            if (rows.length === 0) return null;
            return (
              <div
                key={group}
                role="group"
                aria-labelledby={`${listId}-${group}`}
              >
                <div className="palette-group" id={`${listId}-${group}`}>
                  {group === "Pages" && !q ? "Go to" : group}
                </div>
                {rows.map((result) => {
                  index += 1;
                  const at = index;
                  return (
                    <div
                      key={result.key}
                      id={`${listId}-${at}`}
                      data-index={at}
                      role="option"
                      aria-selected={at === activeIndex}
                      className={`prow ${result.sub ? "prow-tall" : ""}`.trim()}
                      onPointerMove={() => at !== activeIndex && setActive(at)}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={(event) =>
                        open(result, event.metaKey || event.ctrlKey)
                      }
                    >
                      <Icon name={result.icon} />
                      <span className="prow-label">
                        <Highlight text={result.label} query={q} />
                        {result.sub && (
                          <span className="prow-sub">
                            <Highlight text={result.sub} query={q} />
                          </span>
                        )}
                      </span>
                      {result.badge && (
                        <span className={`badge b-${result.badge.tone}`}>
                          {result.badge.text}
                        </span>
                      )}
                      {result.mono ? (
                        <span className="prow-hint mono" title={result.mono}>
                          <Highlight text={shortId(result.mono, q)} query={q} />
                        </span>
                      ) : (
                        result.hint && (
                          <span className="prow-hint">{result.hint}</span>
                        )
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
        <div className="palette-foot" aria-hidden="true">
          <span>
            <span className="kbd">↑</span>
            <span className="kbd">↓</span>
            Move
          </span>
          <span>
            <span className="kbd">↵</span>
            Open
          </span>
          <span>
            <span className="kbd">{MOD_KEY}</span>
            <span className="kbd">↵</span>
            New tab
          </span>
          {scopes.length > 1 && (
            <span>
              <span className="kbd">Tab</span>
              Search in
            </span>
          )}
          {results.length > 0 && (
            <span className="palette-count">
              {results.length === 1 ? "1 result" : `${results.length} results`}
            </span>
          )}
        </div>
      </div>
    </dialog>
  );
}

/** Bolds the first place `query` (or failing that, its first word) appears in `text`. */
function Highlight({ text, query }: { text: string; query: string }) {
  const lower = text.toLowerCase();
  const candidates = [query, ...query.split(/\s+/)].filter(
    (part) => part.length > 0,
  );
  for (const part of candidates) {
    const at = lower.indexOf(part.toLowerCase());
    if (at < 0) continue;
    return (
      <>
        {text.slice(0, at)}
        <b>{text.slice(at, at + part.length)}</b>
        {text.slice(at + part.length)}
      </>
    );
  }
  return <>{text}</>;
}
