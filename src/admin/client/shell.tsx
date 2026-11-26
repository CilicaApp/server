/**
 * The app shell: sidebar (pages the role can open, counts that need a person, the signed-in admin
 * and their sign-in's countdown), the top bar (breadcrumbs, the jump palette, the health pill),
 * and the content region.
 */
import {
  createContext,
  type KeyboardEvent,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { PageDefinition, PageId } from "../access.ts";
import { ROLE_NAMES } from "../access.ts";
import { api, withQuery } from "./api.ts";
import { until } from "./format.ts";
import { useDebounced, useRemembered } from "./hooks.ts";
import type { Overview } from "./pages/types.ts";
import { followLink, navigate } from "../../web/client/router.ts";
import { useAdmin } from "./session.tsx";
import { Icon, type IconName, Mark } from "./ui/icons.tsx";
import { Dialog, Menu } from "./ui/overlays.tsx";
import { HEALTH } from "./ui/layout.tsx";

// ---------- Breadcrumbs ---------- //

/** Lets a page name the object it has open, for the breadcrumbs. */
export const CrumbContext = createContext<(label: string | null) => void>(
  () => undefined,
);

/** Names the open object in the breadcrumbs while the calling component is shown. */
export function useCrumb(label: string | null | undefined): void {
  const set = useContext(CrumbContext);
  useEffect(() => {
    set(label ?? null);
    return () => set(null);
  }, [label, set]);
}

/** Each page's icon (design system: Icons). */
const PAGE_ICONS: Record<PageId, IconName> = {
  overview: "overview",
  accounts: "users",
  organizations: "org",
  plans: "layers",
  usage: "chart",
  sharing: "link",
  jobs: "jobs",
  integrations: "plug",
  audit: "scroll",
  system: "server",
  settings: "gear",
  admins: "shield",
};

/** The theme, chosen per browser. System follows the operating system. */
export type Theme = "system" | "light" | "dark";

/** Applies a theme to the document. */
export function applyTheme(theme: Theme): void {
  if (theme === "system")
    document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", theme);
}

// ---------- Shell ---------- //

/** The shell around every dashboard page. */
export function Shell({
  page,
  serverName,
  overview,
  children,
}: {
  page: PageDefinition;
  serverName: string;
  overview: Overview | null;
  children: ReactNode;
}) {
  const { access } = useAdmin();
  const [crumb, setCrumb] = useState<string | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  const [jumpOpen, setJumpOpen] = useState(false);

  // ⌘K / Ctrl K opens the jump palette; / focuses the page's search field
  useEffect(() => {
    const keys = (event: globalThis.KeyboardEvent) => {
      const typing = (event.target as HTMLElement).closest(
        "input, textarea, select, [contenteditable]",
      );
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setJumpOpen(true);
      } else if (event.key === "/" && !typing) {
        const search =
          document.querySelector<HTMLInputElement>("[data-page-search]");
        if (search) {
          event.preventDefault();
          search.focus();
        }
      }
    };
    document.addEventListener("keydown", keys);
    return () => document.removeEventListener("keydown", keys);
  }, []);

  // Close the off-canvas sidebar when the page changes
  useEffect(() => setNavOpen(false), [page.id]);

  const counts: Partial<Record<PageId, { value: number; label: string }>> = {};
  if (overview?.jobs.failed)
    counts.jobs = {
      value: overview.jobs.failed,
      label: `${overview.jobs.failed} failed jobs`,
    };
  if (overview?.failingDeliveries)
    counts.integrations = {
      value: overview.failingDeliveries,
      label: `${overview.failingDeliveries} failed webhook deliveries today`,
    };

  return (
    <div className="app">
      <div className="shell">
        <Sidebar
          pages={access.pages()}
          current={page.id}
          counts={counts}
          serverName={serverName}
          people={overview?.counts.accounts ?? null}
          open={navOpen}
          onClose={() => setNavOpen(false)}
        />
        <div className="main">
          <header className="topbar">
            <button
              type="button"
              className="iconbtn menubtn"
              aria-label="Open navigation"
              title="Open navigation"
              aria-expanded={navOpen}
              onClick={() => setNavOpen(true)}
            >
              <Icon name="panel" />
            </button>
            <nav className="crumbs" aria-label="Breadcrumbs">
              {crumb ? (
                <>
                  <a href={page.path} onClick={followLink}>
                    {page.title}
                  </a>
                  <Icon name="chev-r" />
                  <span className="cur" aria-current="page">
                    {crumb}
                  </span>
                </>
              ) : (
                <span className="cur" aria-current="page">
                  {page.title}
                </span>
              )}
            </nav>
            <button
              type="button"
              className="jump"
              aria-label="Search accounts, organisations and pages"
              onClick={() => setJumpOpen(true)}
            >
              <Icon name="search" />
              <span>Search accounts, IDs, pages</span>
              <span className="kbds">
                <span className="kbd">⌘</span>
                <span className="kbd">K</span>
              </span>
            </button>
            {overview && (
              <HealthPill overview={overview} linked={access.opens("system")} />
            )}
          </header>
          <main className="content" id="content">
            <CrumbContext.Provider value={setCrumb}>
              {children}
            </CrumbContext.Provider>
          </main>
        </div>
      </div>
      {navOpen && (
        <div
          className="side-scrim"
          aria-hidden="true"
          onClick={() => setNavOpen(false)}
        />
      )}
      {jumpOpen && <JumpPalette onClose={() => setJumpOpen(false)} />}
    </div>
  );
}

/** Summarises System: the worst state among the services that are set up. */
function HealthPill({
  overview,
  linked,
}: {
  overview: Overview;
  linked: boolean;
}) {
  const down = overview.health.filter((cell) => cell.status === "down").length;
  const degraded = overview.health.filter(
    (cell) => cell.status === "degraded",
  ).length;
  const [tone, status, text] = down
    ? ([
        "danger",
        "down",
        down === 1 ? "1 service is down" : `${down} services are down`,
      ] as const)
    : degraded
      ? ([
          "warning",
          "degraded",
          degraded === 1
            ? "1 service degraded"
            : `${degraded} services degraded`,
        ] as const)
      : (["success", "healthy", "All services healthy"] as const);
  const content = (
    <>
      <Icon name={HEALTH[status].icon} />
      <span>{text}</span>
    </>
  );
  return linked ? (
    <a
      className={`healthpill b-${tone}`}
      href="/admin/system"
      onClick={followLink}
      aria-label={`${text}. Open System.`}
      title="Open System"
    >
      {content}
    </a>
  ) : (
    <span className={`healthpill b-${tone}`} role="status">
      {content}
    </span>
  );
}

// ---------- Sidebar ---------- //

/** Pages grouped as in the design system, the admin at the foot. */
function Sidebar({
  pages,
  current,
  counts,
  serverName,
  people,
  open,
  onClose,
}: {
  pages: PageDefinition[];
  current: PageId;
  counts: Partial<Record<PageId, { value: number; label: string }>>;
  serverName: string;
  people: number | null;
  open: boolean;
  onClose(): void;
}) {
  const groups: Array<{ name: string | null; pages: PageDefinition[] }> = [];
  for (const page of pages) {
    const last = groups[groups.length - 1];
    if (last && last.name === page.group) last.pages.push(page);
    else groups.push({ name: page.group, pages: [page] });
  }
  return (
    <aside
      className={`side ${open ? "open" : ""}`.trim()}
      aria-label="Dashboard"
    >
      <div className="side-top">
        <Mark />
        <div className="nm">
          <b>{serverName}</b>
          <span>
            {people === null
              ? location.host
              : `${location.host} · ${people === 1 ? "1 person" : `${people.toLocaleString("en-GB")} people`}`}
          </span>
        </div>
        <button
          type="button"
          className="iconbtn side-close"
          aria-label="Close navigation"
          title="Close navigation"
          onClick={onClose}
        >
          <Icon name="x" />
        </button>
      </div>
      <nav className="side-nav" aria-label="Pages">
        {groups.map((group) => (
          <div key={group.name ?? "top"} className="side-section">
            {group.name && <div className="side-group">{group.name}</div>}
            {group.pages.map((page) => {
              const count = counts[page.id];
              return (
                <a
                  key={page.id}
                  href={page.path}
                  className="side-row"
                  title={page.title}
                  aria-current={page.id === current ? "page" : undefined}
                  onClick={followLink}
                >
                  <Icon name={PAGE_ICONS[page.id]} />
                  <span className="lbl-t">{page.title}</span>
                  {count && (
                    <span className="count count-attn" aria-label={count.label}>
                      {count.value}
                    </span>
                  )}
                </a>
              );
            })}
          </div>
        ))}
      </nav>
      <SidebarFoot />
    </aside>
  );
}

/** The signed-in admin, their role and the sign-in's countdown, the theme and Sign out. */
function SidebarFoot() {
  const { me, signOut, stepUp } = useAdmin();
  const [, tick] = useState(0);
  const [theme, setTheme] = useRemembered<Theme>("theme", "system", [
    "system",
    "light",
    "dark",
  ]);
  useEffect(() => applyTheme(theme), [theme]);

  // Count down once a minute (every few seconds near the end)
  const left = new Date(me.expiresAt).getTime() - Date.now();
  useEffect(() => {
    const timer = setInterval(
      () => tick((n) => n + 1),
      left < 6 * 60_000 ? 5_000 : 60_000,
    );
    return () => clearInterval(timer);
  }, [left]);
  const ending = left < 5 * 60_000;

  const themeIcons: Record<Theme, IconName> = {
    system: "monitor",
    light: "sun",
    dark: "moon",
  };
  return (
    <div className="side-foot">
      {ending && (
        <div className="alert a-warning side-alert" role="status">
          <Icon name="clock" />
          <div className="d">
            Your admin session ends in {until(me.expiresAt)}.
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void stepUp()}
          >
            Stay signed in
          </button>
        </div>
      )}
      <div className="me">
        <span className="avatar">
          {(me.name || me.email).slice(0, 2).toUpperCase()}
        </span>
        <div className="nm">
          <b title={me.email}>{me.email}</b>
          <span className={ending ? "warn" : undefined}>
            {ROLE_NAMES[me.role]} · ends in {until(me.expiresAt)}
          </span>
        </div>
        <Menu
          label="Theme"
          align="start"
          items={(["system", "light", "dark"] as const).map((option) => ({
            label:
              option === "system"
                ? "Match the system"
                : option === "light"
                  ? "Light"
                  : "Dark",
            icon: themeIcons[option],
            onSelect: () => setTheme(option),
          }))}
          trigger={({ open, toggle, ref, menuId }) => (
            <button
              ref={ref}
              type="button"
              className="iconbtn"
              aria-label={`Theme: ${theme}`}
              title="Theme"
              aria-haspopup="menu"
              aria-expanded={open}
              aria-controls={open ? menuId : undefined}
              onClick={toggle}
            >
              <Icon name={themeIcons[theme]} />
            </button>
          )}
        />
        <button
          type="button"
          className="iconbtn"
          aria-label="Sign out"
          title="Sign out"
          onClick={() => void signOut()}
        >
          <Icon name="logout" />
        </button>
      </div>
    </div>
  );
}

// ---------- Jump palette ---------- //

/** One result in the jump palette. */
interface JumpResult {
  group: "Pages" | "Accounts" | "Organisations";
  label: string;
  detail?: string;
  path: string;
}

/** ⌘K: jump to a page, an account (by email, name or ID) or an organisation. */
function JumpPalette({ onClose }: { onClose(): void }) {
  const { access } = useAdmin();
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<JumpResult[]>([]);
  const [active, setActive] = useState(0);
  const settled = useDebounced(query.trim(), 200);
  const list = useRef<HTMLUListElement>(null);

  // Pages match by name at once; accounts and organisations ask the server
  const pages = useMemo<JumpResult[]>(
    () =>
      access
        .pages()
        .filter((page) =>
          page.title.toLowerCase().includes(query.trim().toLowerCase()),
        )
        .map((page) => ({
          group: "Pages",
          label: page.title,
          path: page.path,
        })),
    [access, query],
  );
  useEffect(() => {
    if (settled.length < 2) {
      setFound([]);
      return;
    }
    let current = true;
    const searches: Array<Promise<JumpResult[]>> = [
      api
        .get<{ accounts: Array<{ id: string; email: string; name: string }> }>(
          withQuery("/accounts", { search: settled, limit: 6 }),
        )
        .then((data) =>
          data.accounts.map((account) => ({
            group: "Accounts" as const,
            label: account.email,
            detail: account.id,
            path: `/admin/accounts/${account.id}`,
          })),
        ),
    ];
    if (access.can("organizations:read"))
      searches.push(
        api
          .get<{
            organizations: Array<{ id: string; name: string; slug: string }>;
          }>(withQuery("/organizations", { limit: 200 }))
          .then((data) =>
            data.organizations
              .filter((org) =>
                [org.name, org.slug, org.id].some((text) =>
                  text.toLowerCase().includes(settled.toLowerCase()),
                ),
              )
              .slice(0, 6)
              .map((org) => ({
                group: "Organisations" as const,
                label: org.name,
                detail: org.id,
                path: `/admin/organisations/${org.id}`,
              })),
          ),
      );
    Promise.all(
      searches.map((search) => search.catch(() => [] as JumpResult[])),
    ).then((groups) => current && setFound(groups.flat()));
    return () => {
      current = false;
    };
  }, [settled, access]);

  const results = [...pages, ...found];
  useEffect(() => setActive(0), [query, found.length]);

  const go = (result: JumpResult | undefined) => {
    if (!result) return;
    onClose();
    navigate(result.path);
  };
  const keys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : results.length - 1;
      setActive((current) =>
        results.length ? (current + step) % results.length : 0,
      );
    } else if (event.key === "Enter") {
      event.preventDefault();
      go(results[active]);
    }
  };

  return (
    <Dialog title="Jump to" onClose={onClose} wide>
      <div className="palette">
        <div className="field palette-field">
          <Icon name="search" />
          <input
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls="jump-results"
            aria-activedescendant={
              results.length ? `jump-${active}` : undefined
            }
            aria-label="Search accounts by email, name or ID, organisations and pages"
            placeholder="Search by email, name, ID or page"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={keys}
          />
        </div>
        <ul
          className="palette-results"
          id="jump-results"
          role="listbox"
          ref={list}
          aria-label="Results"
        >
          {results.length === 0 && (
            <li className="palette-empty" role="presentation">
              {settled.length >= 2
                ? `Nothing matches "${settled}".`
                : "Type an email, a name, an ID or a page."}
            </li>
          )}
          {results.map((result, index) => (
            <li
              key={`${result.group}-${result.path}`}
              id={`jump-${index}`}
              role="option"
              aria-selected={index === active}
              className="palette-item"
              onPointerMove={() => setActive(index)}
              onClick={() => go(result)}
            >
              <span className="palette-group">{result.group}</span>
              <span className="palette-label">{result.label}</span>
              {result.detail && (
                <span className="mono faint palette-detail">
                  {result.detail}
                </span>
              )}
            </li>
          ))}
        </ul>
      </div>
    </Dialog>
  );
}
