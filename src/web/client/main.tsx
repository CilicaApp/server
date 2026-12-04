/**
 * The account pages' entry: loads the server's capabilities, then shows the page for the path.
 */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  ApiError,
  type Capabilities,
  clearSignInSecrets,
  getCapabilities,
} from "./api.ts";
import { DesktopSignInPage } from "./pages/DesktopSignIn.tsx";
import { DevicePage } from "./pages/Device.tsx";
import { GetTheAppPage } from "./pages/GetTheApp.tsx";
import { ForgotPasswordPage, ResetPasswordPage } from "./pages/Password.tsx";
import { SharedLinkPage } from "./pages/Shared.tsx";
import { SignedInPage } from "./pages/SignedIn.tsx";
import { SignInPage } from "./pages/SignIn.tsx";
import { SignUpPage } from "./pages/SignUp.tsx";
import { StartOverPage, UnlockPage } from "./pages/Unlock.tsx";
import { WebEditorPage } from "./pages/WebEditor.tsx";
import { useLocation } from "./router.ts";
import { Button, Loading, Notice, ServerContext, Shell, Step } from "./ui.tsx";

/** Browser tab titles, by page. */
const TITLES: Record<string, (server: string) => string> = {
  "/signin": (server) => `Sign in to ${server}`,
  "/signup": (server) => `Create an account on ${server}`,
  "/device": () => "Sign in to Cilica",
  "/desktop-sign-in": () => "Sign in to Cilica",
  "/forgot-password": () => "Reset your password",
  "/reset-password": () => "Choose a new password",
  "/signed-in": (server) => `Email confirmed on ${server}`,
  "/get-the-app": () => "Open Cilica",
  "/app": () => "Cilica",
  "/unlock": () => "Unlock Cilica",
  "/start-over": () => "Start over",
  "/shared": () => "Shared note",
};

/** Picks the page for the current path. Unknown paths show sign in. */
function Page({ path, params }: { path: string; params: URLSearchParams }) {
  if (path.startsWith("/shared/")) return <SharedLinkPage />;
  switch (path) {
    case "/signup":
      return <SignUpPage params={params} />;
    case "/device":
      return <DevicePage params={params} />;
    case "/desktop-sign-in":
      return <DesktopSignInPage params={params} />;
    case "/forgot-password":
      return <ForgotPasswordPage />;
    case "/reset-password":
      return <ResetPasswordPage params={params} />;
    case "/signed-in":
      return <SignedInPage params={params} />;
    case "/get-the-app":
      return <GetTheAppPage />;
    case "/app":
      return <WebEditorPage />;
    case "/unlock":
      return <UnlockPage />;
    case "/start-over":
      return <StartOverPage />;
    default:
      return <SignInPage params={params} />;
  }
}

/** The app: capabilities first, then the page in the frame. */
function App() {
  const { path, params } = useLocation();
  const [server, setServer] = useState<Capabilities | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    setError(null);
    getCapabilities()
      .then(setServer)
      .catch((caught) =>
        setError(caught instanceof ApiError ? caught.message : String(caught)),
      );
  };
  useEffect(load, []);

  // The tab says where you are
  useEffect(() => {
    const titled = path.startsWith("/shared/") ? "/shared" : path;
    document.title = (TITLES[titled] ?? TITLES["/signin"]!)(
      server?.name ?? "Cilica",
    );
  }, [path, server]);

  return (
    <ServerContext.Provider value={server}>
      <Shell server={server?.name ?? null}>
        {server ? (
          // The key restarts a page's state (and its entrance) when the path changes
          <div className="page" key={`${path}?${params}`}>
            <Page path={path} params={params} />
          </div>
        ) : error ? (
          <Step title="Couldn't load this page">
            <Notice>{error}</Notice>
            <Button variant="primary" onClick={load}>
              Try again
            </Button>
          </Step>
        ) : (
          <Loading />
        )}
      </Shell>
    </ServerContext.Provider>
  );
}

// What a sign-in left for the web build is never for these pages
clearSignInSecrets();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
