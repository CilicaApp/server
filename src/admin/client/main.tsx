/**
 * The dashboard's entry. Decides what the person sees: first-run setup, sign-in, strong sign-in
 * setup, or the shell with the page for the path (only pages their role can open).
 */
import { StrictMode, useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { MOVED_PATHS, PAGES, type PageDefinition } from "../access.ts";
import { useLocation } from "../../web/client/router.ts";
import { navigate } from "../../web/client/router.ts";
import {
  ApiError,
  api,
  connectPrompts,
  getMe,
  hasStrongSignIn,
  type Me,
  messageOf,
  signOut,
} from "./api.ts";
import { SetupPage, SignInPage, StrongSignInPage, AuthFrame } from "./auth.tsx";
import { StepUpDialog } from "./identity.tsx";
import { useRemembered } from "./hooks.ts";
import { AccountsPage } from "./pages/accounts.tsx";
import { ActivityPage } from "./pages/activity.tsx";
import { IntegrationsPage } from "./pages/integrations.tsx";
import { OrganizationsPage } from "./pages/organizations.tsx";
import { HomePage } from "./pages/home.tsx";
import { PlansPage } from "./pages/plans.tsx";
import { SettingsPage } from "./pages/settings.tsx";
import { SharingPage } from "./pages/sharing.tsx";
import { SystemPage } from "./pages/system.tsx";
import type { Overview } from "./pages/types.ts";
import { UsagePage } from "./pages/usage.tsx";
import { SessionContext, sessionFor } from "./session.tsx";
import { applyTheme, Shell, type Theme } from "./shell.tsx";
import { Button, State } from "./ui/controls.tsx";
import { Presence, ToastProvider } from "./ui/overlays.tsx";

/**
 * Where a path from before the redesign lives now (`/admin/accounts/<id>` → `/admin/people/<id>`),
 * or null when it hasn't moved.
 */
function moved(path: string): string | null {
  const trimmed = path.replace(/\/+$/, "");
  for (const [old, now] of Object.entries(MOVED_PATHS)) {
    if (trimmed === old) return now;
    if (trimmed.startsWith(`${old}/`)) return now + trimmed.slice(old.length);
  }
  return null;
}

/** The page for a path, and the id of the object open in it (`/admin/people/<id>`). */
function route(path: string): {
  page: PageDefinition | null;
  objectId: string | null;
} {
  const trimmed = path.replace(/\/+$/, "") || "/admin";
  if (trimmed === "/admin") return { page: PAGES[0]!, objectId: null };
  for (const page of PAGES.slice(1)) {
    if (trimmed === page.path) return { page, objectId: null };
    if (trimmed.startsWith(`${page.path}/`))
      return {
        page,
        objectId: decodeURIComponent(trimmed.slice(page.path.length + 1)),
      };
  }
  return { page: null, objectId: null };
}

/** Who's here, as far as the dashboard knows. */
type Gate =
  | { kind: "loading" }
  | { kind: "signed-out"; notice: string | null }
  | { kind: "not-admin"; message: string }
  | { kind: "failed"; message: string }
  | { kind: "admin"; me: Me };

/** The dashboard. */
function App() {
  const { path, params } = useLocation();
  const [gate, setGate] = useState<Gate>({ kind: "loading" });
  const [overview, setOverview] = useState<Overview | null>(null);
  const [stepUp, setStepUp] = useState<((confirmed: boolean) => void) | null>(
    null,
  );
  const [theme] = useRemembered<Theme>("theme", "system", [
    "system",
    "light",
    "dark",
  ]);
  useEffect(() => applyTheme(theme), [theme]);

  // Old bookmarks land on the page that replaced theirs
  const movedTo = moved(path);
  useEffect(() => {
    if (!movedTo) return;
    const [to, hash] = movedTo.split("#");
    navigate(`${to}${location.search}${hash ? `#${hash}` : ""}`, {
      replace: true,
    });
  }, [movedTo]);

  // Who's signed in
  const load = useCallback(async (): Promise<Me | null> => {
    try {
      const me = await getMe();
      setGate(
        me ? { kind: "admin", me } : { kind: "signed-out", notice: null },
      );
      return me;
    } catch (caught) {
      setGate(
        caught instanceof ApiError && caught.status === 403
          ? { kind: "not-admin", message: caught.message }
          : { kind: "failed", message: messageOf(caught) },
      );
      return null;
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  // The server's prompts: confirm it's you, or the sign-in ended
  const pendingStepUp = useRef<Promise<boolean> | null>(null);
  const askStepUp = useCallback((): Promise<boolean> => {
    pendingStepUp.current ??= new Promise<boolean>((resolve) => {
      setStepUp(() => (confirmed: boolean) => {
        setStepUp(null);
        pendingStepUp.current = null;
        if (confirmed) void load();
        resolve(confirmed);
      });
    });
    return pendingStepUp.current;
  }, [load]);
  useEffect(
    () =>
      connectPrompts({
        stepUp: askStepUp,
        signedOut: (notice) => setGate({ kind: "signed-out", notice }),
      }),
    [askStepUp],
  );

  // The sign-in ends after 12 hours; say so when it does
  const me = gate.kind === "admin" ? gate.me : null;
  useEffect(() => {
    if (!me) return;
    const left = new Date(me.expiresAt).getTime() - Date.now();
    const timer = setTimeout(
      () =>
        setGate({
          kind: "signed-out",
          notice: "Your dashboard sign-in has expired. Sign in again.",
        }),
      Math.max(0, Math.min(left, 2 ** 31 - 1)),
    );
    return () => clearTimeout(timer);
  }, [me]);

  // Health and counts for the shell, refreshed every minute
  const strong = me !== null && hasStrongSignIn(me);
  useEffect(() => {
    if (!strong) return;
    let current = true;
    const refresh = () =>
      api.get<Overview>("/overview").then(
        (data) => current && setOverview(data),
        () => undefined,
      );
    void refresh();
    const timer = setInterval(refresh, 60_000);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [strong]);

  // First-run setup is outside the sign-in
  if (path.replace(/\/+$/, "") === "/admin/setup")
    return (
      <SetupPage
        me={me}
        onSignedIn={load}
        onFinish={() => {
          navigate("/admin?welcome=1", { replace: true });
          void load();
        }}
      />
    );

  switch (gate.kind) {
    case "loading":
      return <main className="auth" aria-busy="true" />;
    case "signed-out":
      return (
        <SignInPage
          serverName="Cilica"
          notice={gate.notice}
          onSignedIn={() => void load()}
        />
      );
    case "failed":
      return (
        <AuthFrame brand="Cilica admin">
          <h1>Couldn't load the dashboard</h1>
          <p>{gate.message}</p>
          <Button kind="primary" size="lg" block onClick={() => void load()}>
            Try again
          </Button>
        </AuthFrame>
      );
    case "not-admin":
      return (
        <AuthFrame brand="Cilica admin">
          <h1>This account isn't an admin</h1>
          <p>
            {gate.message} Sign in with an admin account, or ask the server's
            owner to give you a role.
          </p>
          <Button
            kind="primary"
            size="lg"
            block
            onClick={() => void signOut().then(load)}
          >
            Sign out
          </Button>
        </AuthFrame>
      );
  }

  const admin = gate.me;
  if (!hasStrongSignIn(admin))
    return <StrongSignInPage me={admin} onDone={() => void load()} />;

  const session = sessionFor(admin, {
    refresh: async () => {
      await load();
    },
    signOut: async () => {
      await signOut().catch(() => undefined);
      setGate({
        kind: "signed-out",
        notice: "You've signed out of the dashboard.",
      });
    },
    stepUp: askStepUp,
  });
  const { page, objectId } = route(path);
  const allowed = page && session.access.opens(page.id) ? page : null;

  return (
    <SessionContext.Provider value={session}>
      <ToastProvider>
        <Shell
          page={allowed ?? page ?? PAGES[0]!}
          server={admin}
          overview={overview}
        >
          {allowed ? (
            <Page
              id={allowed.id}
              objectId={objectId}
              params={params}
              overview={overview}
            />
          ) : (
            <div className="page">
              <State
                icon={page ? "lock" : "search"}
                title={
                  page
                    ? "Your role can't open this page"
                    : "There's nothing at this address"
                }
                actions={
                  <Button
                    kind="secondary"
                    size="sm"
                    onClick={() => navigate("/admin")}
                  >
                    Open the overview
                  </Button>
                }
              >
                {page
                  ? "Ask the server's owner if you need it."
                  : "Check the address, or find what you need from the sidebar or with ⌘K."}
              </State>
            </div>
          )}
        </Shell>
        <Presence>{stepUp && <StepUpDialog onDone={stepUp} />}</Presence>
      </ToastProvider>
    </SessionContext.Provider>
  );
}

/** The page component for an id. */
function Page({
  id,
  objectId,
  params,
  overview,
}: {
  id: PageDefinition["id"];
  objectId: string | null;
  params: URLSearchParams;
  overview: Overview | null;
}) {
  switch (id) {
    case "home":
      return <HomePage overview={overview} welcome={params.has("welcome")} />;
    case "people":
      return <AccountsPage openId={objectId} params={params} />;
    case "organizations":
      return <OrganizationsPage openId={objectId} />;
    case "moderation":
      return <SharingPage />;
    case "plans":
      return <PlansPage />;
    case "services":
      return <SettingsPage page="services" />;
    case "developers":
      return <IntegrationsPage params={params} />;
    case "settings":
      return <SettingsPage page="settings" />;
    case "insights":
      return <UsagePage params={params} />;
    case "activity":
      return <ActivityPage params={params} overview={overview} />;
    case "system":
      return <SystemPage />;
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
