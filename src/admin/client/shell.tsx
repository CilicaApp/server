/**
 * The app shell: the sidebar (the server and its health, the jump field, pages the role can open
 * grouped by what the person came to do with setup at the foot, counts that need a person, and the
 * signed-in admin with their sign-in's countdown) and, beside it, the rounded content sheet with a
 * slim top bar of breadcrumbs.
 */
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import type { PageDefinition, PageId } from "../access.ts";
import { ROLE_NAMES } from "../access.ts";
import type { Me } from "./api.ts";
import { initials, plural, until } from "./format.ts";
import { useRemembered } from "./hooks.ts";
import type { Overview } from "./pages/types.ts";
import { followLink, navigate } from "../../web/client/router.ts";
import { useAdmin } from "./session.tsx";
import { Icon, type IconName, Mark } from "./ui/icons.tsx";
import { Segmented } from "./ui/controls.tsx";
import { Dialog, Menu, Presence, useToast } from "./ui/overlays.tsx";
import { Keycap } from "./ui/shortcuts.tsx";
import { JumpPalette, MOD_KEY, type PaletteAction } from "./palette.tsx";
import { HEALTH, healthSummary } from "./ui/layout.tsx";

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
  home: "home",
  people: "users",
  organizations: "org",
  moderation: "flag",
  plans: "layers",
  services: "plug",
  developers: "code",
  settings: "gear",
  insights: "chart",
  activity: "activity",
  system: "server",
};

/** `G` then a letter goes to a page, as the shortcut sheet lists. */
const GO_KEYS: Record<string, PageId> = {
  h: "home",
  p: "people",
  o: "organizations",
  m: "moderation",
  s: "services",
  a: "activity",
  y: "system",
};

/** The theme, chosen per browser. System follows the operating system. */
export type Theme = "system" | "light" | "dark";

/** Applies a theme to the document. */
export function applyTheme(theme: Theme): void {
  if (theme === "system")
    document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", theme);
}

const THEME_ICONS: Record<Theme, IconName> = {
  system: "monitor",
  light: "sun",
  dark: "moon",
};

/** The theme choices in the account menu, shown as icons. */
const THEME_OPTIONS: Array<{ value: Theme; label: string; icon: IconName }> = [
  { value: "system", label: "Match the system", icon: THEME_ICONS.system },
  { value: "light", label: "Light", icon: THEME_ICONS.light },
  { value: "dark", label: "Dark", icon: THEME_ICONS.dark },
];

/** The remembered theme and a way to change it, shared by the account menu and the palette. */
interface ThemeChoice {
  theme: Theme;
  setTheme(theme: Theme): void;
}

/** Remembers the theme per browser and applies it. */
function useTheme(): ThemeChoice {
  const [theme, setTheme] = useRemembered<Theme>("theme", "system", [
    "system",
    "light",
    "dark",
  ]);
  useEffect(() => applyTheme(theme), [theme]);
  return { theme, setTheme };
}

/** What the jump palette can do besides opening things. */
function paletteActions(
  { theme, setTheme }: ThemeChoice,
  signOut: () => Promise<void>,
  stepUp: () => Promise<boolean>,
): PaletteAction[] {
  const themes: Array<{ value: Theme; label: string }> = [
    { value: "light", label: "Use the light theme" },
    { value: "dark", label: "Use the dark theme" },
    { value: "system", label: "Match the system theme" },
  ];
  return [
    ...themes
      .filter((option) => option.value !== theme)
      .map((option) => ({
        key: `theme-${option.value}`,
        label: option.label,
        icon: THEME_ICONS[option.value],
        keywords: "theme appearance colour mode",
        run: () => setTheme(option.value),
      })),
    {
      key: "stay",
      label: "Stay signed in",
      icon: "passkey",
      keywords: "extend session renew confirm",
      run: () => void stepUp(),
    },
    {
      key: "sign-out",
      label: "Sign out",
      icon: "logout",
      keywords: "log out leave",
      run: () => void signOut(),
    },
  ];
}

// ---------- Shell ---------- //

/** The shell around every dashboard page. */
export function Shell({
  page,
  server,
  overview,
  children,
}: {
  page: PageDefinition;
  server: ServerFacts;
  overview: Overview | null;
  children: ReactNode;
}) {
  const { access, signOut, stepUp } = useAdmin();
  const [crumb, setCrumb] = useState<string | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  const [jumpOpen, setJumpOpen] = useState(false);
  const [keysOpen, setKeysOpen] = useState(false);
  const goPending = useRef(0);
  const content = useRef<HTMLElement>(null);
  const theme = useTheme();

  // The sheet scrolls, not the window, so a new page starts at its top
  useEffect(() => {
    content.current?.scrollTo(0, 0);
  }, [page.id]);

  // ⌘K opens the jump palette, / focuses the page's search, ? lists the keys, G then a letter goes
  useEffect(() => {
    const keys = (event: globalThis.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setJumpOpen(true);
        return;
      }
      const typing = (event.target as HTMLElement).closest(
        "input, textarea, select, [contenteditable]",
      );
      if (typing || event.metaKey || event.ctrlKey || event.altKey) return;
      if (document.querySelector("dialog[open]")) return;
      if (event.key === "/") {
        const search =
          document.querySelector<HTMLInputElement>("[data-page-search]");
        if (search) {
          event.preventDefault();
          search.focus();
        }
      } else if (event.key === "?") {
        event.preventDefault();
        setKeysOpen(true);
      } else if (event.key.toLowerCase() === "g") {
        goPending.current = Date.now();
      } else if (Date.now() - goPending.current < 1200) {
        goPending.current = 0;
        const target = GO_KEYS[event.key.toLowerCase()];
        const destination =
          target && access.pages().find((p) => p.id === target);
        if (destination) {
          event.preventDefault();
          navigate(destination.path);
        }
      }
    };
    document.addEventListener("keydown", keys);
    return () => document.removeEventListener("keydown", keys);
  }, [access]);

  // Close the off-canvas sidebar when the page changes
  useEffect(() => setNavOpen(false), [page.id]);

  const counts: Partial<Record<PageId, { value: number; label: string }>> = {};
  if (overview?.jobs.failed)
    counts.activity = {
      value: overview.jobs.failed,
      label: `${overview.jobs.failed} failed jobs`,
    };
  if (overview?.failingDeliveries)
    counts.developers = {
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
          server={server}
          overview={overview}
          open={navOpen}
          onClose={() => setNavOpen(false)}
          onJump={() => setJumpOpen(true)}
          onKeys={() => setKeysOpen(true)}
          theme={theme}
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
          </header>
          <main className="content" id="content" ref={content}>
            <CrumbContext.Provider value={setCrumb}>
              {children}
            </CrumbContext.Provider>
          </main>
        </div>
      </div>
      <Presence>
        {navOpen && (
          <div
            className="side-scrim"
            aria-hidden="true"
            onClick={() => setNavOpen(false)}
          />
        )}
      </Presence>
      <Presence>
        {jumpOpen && (
          <JumpPalette
            onClose={() => setJumpOpen(false)}
            current={page.id}
            pageIcons={PAGE_ICONS}
            actions={paletteActions(theme, signOut, stepUp)}
          />
        )}
      </Presence>
      <Presence>
        {keysOpen && <ShortcutSheet onClose={() => setKeysOpen(false)} />}
      </Presence>
    </div>
  );
}

/** Every key the dashboard listens for, grouped by where it works (design system: Keyboard). */
const SHORTCUTS: Array<{ group: string; keys: Array<[string, string[]]> }> = [
  {
    group: "Everywhere",
    keys: [
      ["Search or jump to anything", [MOD_KEY, "K"]],
      ["Search this page", ["/"]],
      ["Go to Home, People or Moderation", ["G", "H · P · M"]],
      ["Go to Services, Activity or System", ["G", "S · A · Y"]],
      ["Show these shortcuts", ["?"]],
    ],
  },
  {
    group: "In a table",
    keys: [
      ["Next or previous row", ["J", "K"]],
      ["Select the row", ["Space"]],
      ["Extend the selection", ["Shift", "↑↓"]],
      ["Open the card", ["Enter"]],
      ["Close the card or clear the selection", ["Esc"]],
    ],
  },
];

/** The shortcut sheet. Buttons carry their own keycaps; this lists the keys that have no button. */
function ShortcutSheet({ onClose }: { onClose(): void }) {
  return (
    <Dialog title="Keyboard shortcuts" onClose={onClose} wide>
      <div className="keys-sheet">
        {SHORTCUTS.map((section) => (
          <section key={section.group}>
            <h3>{section.group}</h3>
            {section.keys.map(([label, caps]) => (
              <div key={label} className="keys-row">
                <span>{label}</span>
                <span className="kbds">
                  {caps.map((cap) => (
                    <Keycap key={cap}>{cap}</Keycap>
                  ))}
                </span>
              </div>
            ))}
          </section>
        ))}
      </div>
      <p className="keys-note">
        Buttons that have a key show it beside their label, like{" "}
        <Keycap>O</Keycap> for Sign out everywhere on a person's card.
      </p>
      <div className="dialog-actions">
        <button
          type="button"
          className="btn btn-primary"
          autoFocus
          onClick={onClose}
        >
          Done
        </button>
      </div>
    </Dialog>
  );
}

// ---------- Sidebar ---------- //

/** What the sidebar's server menu says about the server, from `/me`. */
type ServerFacts = Pick<Me, "serverName" | "serverVersion" | "publicUrl">;

/** The pages, grouped as in the design system: Home alone, then Manage and Monitor; Configure sits at the foot. */
function Sidebar({
  pages,
  current,
  counts,
  server,
  overview,
  open,
  onClose,
  onJump,
  onKeys,
  theme,
}: {
  pages: PageDefinition[];
  current: PageId;
  counts: Partial<Record<PageId, { value: number; label: string }>>;
  server: ServerFacts;
  overview: Overview | null;
  open: boolean;
  onClose(): void;
  onJump(): void;
  onKeys(): void;
  theme: ThemeChoice;
}) {
  // Consecutive pages that share a group form a section; Configure goes to the foot
  const sections: Array<{ name?: string; pages: PageDefinition[] }> = [];
  for (const page of pages.filter((p) => p.group !== "Configure")) {
    const last = sections[sections.length - 1];
    if (last && last.name === page.group) last.pages.push(page);
    else sections.push({ name: page.group, pages: [page] });
  }
  const setup = pages.filter((page) => page.group === "Configure");
  const link = (page: PageDefinition) => (
    <SidebarLink
      key={page.id}
      page={page}
      current={page.id === current}
      count={counts[page.id]}
    />
  );

  return (
    <aside
      className={`side ${open ? "open" : ""}`.trim()}
      aria-label="Dashboard"
    >
      <div className="side-top">
        <ServerMenu server={server} overview={overview} />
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
      <button
        type="button"
        className="jump"
        aria-label="Search people, organisations and pages"
        onClick={onJump}
      >
        <Icon name="search" />
        <span>Search or jump to</span>
        <span className="kbds">
          <Keycap>{MOD_KEY}</Keycap>
          <Keycap>K</Keycap>
        </span>
      </button>
      <nav className="side-nav" aria-label="Pages">
        {sections.map((section) => (
          <div key={section.name ?? "start"} className="side-section">
            {section.name && <div className="side-group">{section.name}</div>}
            {section.pages.map(link)}
          </div>
        ))}
      </nav>
      <div className="side-foot">
        {setup.length > 0 && (
          <nav className="side-section" aria-label="Setup">
            {setup.map(link)}
          </nav>
        )}
        <AccountMenu theme={theme} onKeys={onKeys} />
      </div>
    </aside>
  );
}

/** One page in the sidebar, with its count when something needs a person. */
function SidebarLink({
  page,
  current,
  count,
}: {
  page: PageDefinition;
  current: boolean;
  count?: { value: number; label: string };
}) {
  return (
    <a
      href={page.path}
      className="side-row"
      title={page.title}
      aria-current={current ? "page" : undefined}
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
}

/**
 * The server's name and health, opening a menu with its address, version and size. Health is the
 * worst state among the services that are set up, so a problem shows on every page.
 */
function ServerMenu({
  server,
  overview,
}: {
  server: ServerFacts;
  overview: Overview | null;
}) {
  const { access } = useAdmin();
  const toast = useToast();
  const health = overview && healthSummary(overview);
  const address = new URL(server.publicUrl).host;

  return (
    <Menu
      label="Server"
      align="start"
      head={
        <>
          <b>{server.serverName}</b>
          <span className="mono">{address}</span>
          <span>
            Version {server.serverVersion}
            {overview &&
              ` · ${plural(overview.counts.accounts, "person", "people")}`}
          </span>
        </>
      }
      items={[
        {
          label: "Copy server address",
          icon: "copy",
          hint: "The address people enter in the app to sync with this server",
          onSelect: () =>
            void navigator.clipboard.writeText(server.publicUrl).then(
              () =>
                toast({ title: "Copied the server address", tone: "success" }),
              () =>
                toast({
                  title: "Couldn't copy the address",
                  detail: `Copy it by hand: ${server.publicUrl}`,
                  tone: "danger",
                }),
            ),
        },
        ...(access.opens("system")
          ? [
              {
                label: "Open System",
                icon: "server" as const,
                onSelect: () => navigate("/admin/system"),
              },
            ]
          : []),
      ]}
      trigger={({ open, toggle, ref, menuId }) => (
        <button
          ref={ref}
          type="button"
          className="side-server"
          aria-label={`${server.serverName}${health ? `. ${health.text}` : ""}. Server menu`}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          onClick={toggle}
        >
          <Mark />
          <span className="nm">
            <b>{server.serverName}</b>
            {health ? (
              <span className={`health ${HEALTH[health.status].className}`}>
                <Icon name={HEALTH[health.status].icon} />
                {health.text}
              </span>
            ) : (
              <span>{address}</span>
            )}
          </span>
          <Icon name="chev-up-down" className="ico-xs side-chev" />
        </button>
      )}
    />
  );
}

/**
 * The signed-in admin, their role and the sign-in's countdown, opening a menu with the theme, the
 * keyboard shortcuts and Sign out. Near the end of the sign-in, a warning above offers "Stay
 * signed in".
 */
function AccountMenu({
  theme: { theme, setTheme },
  onKeys,
}: {
  theme: ThemeChoice;
  onKeys(): void;
}) {
  const { me, signOut, stepUp } = useAdmin();
  const [, tick] = useState(0);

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
  const name = me.name || me.email;

  return (
    <>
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
      <Menu
        label="Account"
        align="start"
        head={
          <>
            <b>{name}</b>
            {me.name && <span>{me.email}</span>}
            <div className="menu-theme">
              <span>Theme</span>
              <Segmented
                label="Theme"
                value={theme}
                onChange={setTheme}
                options={THEME_OPTIONS}
                iconOnly
              />
            </div>
          </>
        }
        items={[
          { label: "Keyboard shortcuts", icon: "keyboard", onSelect: onKeys },
          {
            label: "Sign out",
            icon: "logout",
            danger: true,
            separatorBefore: true,
            onSelect: () => void signOut(),
          },
        ]}
        trigger={({ open, toggle, ref, menuId }) => (
          <button
            ref={ref}
            type="button"
            className="me"
            aria-label={`${name}, ${ROLE_NAMES[me.role]}. Account menu`}
            title={me.email}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls={open ? menuId : undefined}
            onClick={toggle}
          >
            <span className="avatar avatar-md">{initials(name)}</span>
            <span className="nm">
              <b>{name}</b>
              <span className={ending ? "warn" : undefined}>
                {ROLE_NAMES[me.role]} · ends in {until(me.expiresAt)}
              </span>
            </span>
            <Icon name="more" className="ico-sm side-chev" />
          </button>
        )}
      />
    </>
  );
}
