import { useEffect, useState } from "react";
import {
  getHome,
  getSession,
  getWebEditorStatus,
  type SessionUser,
  signOut,
  type WebEditorStatus,
} from "../api.ts";
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  MonitorOffIcon,
} from "../icons.tsx";
import { navigate } from "../router.ts";
import { Button, Done, Loading, useServer } from "../ui.tsx";

/** Where people get the desktop app. */
const DOWNLOAD_URL = "https://cilica.si";

/** Why the browser isn't an option, in a few words. */
const WHY_NOT: Record<Exclude<WebEditorStatus["state"], "ready">, string> = {
  off: "Notes in the browser are turned off on this server.",
  not_installed: "Notes in the browser aren't set up on this server.",
  no_plan: "Your plan doesn't include notes in the browser.",
};

/**
 * Where the server's root sends someone who's signed in but can't use the web editor. It says
 * they're signed in, that their notes open in the desktop app, and briefly why not here; then
 * how to get the app, with this server's address to paste in. Admins also get the dashboard.
 */
export function GetTheAppPage() {
  const server = useServer();
  const [user, setUser] = useState<SessionUser | null | undefined>(undefined);
  const [editor, setEditor] = useState<WebEditorStatus | null>(null);
  const [dashboardUrl, setDashboardUrl] = useState<string | null>(null);

  // Who's signed in
  useEffect(() => {
    getSession()
      .then(setUser)
      .catch(() => setUser(null));
  }, []);

  // Why the browser is out, and whether they can open the dashboard
  useEffect(() => {
    if (!user) return;
    getWebEditorStatus()
      .then(setEditor)
      .catch(() => setEditor(null));
    getHome()
      .then((home) => setDashboardUrl(home.dashboardUrl))
      .catch(() => setDashboardUrl(null));
  }, [user]);

  // Signing in comes first; and if the web editor is open after all, go there
  useEffect(() => {
    if (user === null) navigate("/signin", { replace: true });
  }, [user]);
  useEffect(() => {
    if (editor?.state === "ready") location.replace("/app");
  }, [editor]);

  if (!user || editor?.state === "ready") return <Loading />;
  return (
    <Done
      title="You're signed in"
      lead={`To get to your notes on ${server.name}, open Cilica on your computer.`}
      art="laptopDown"
    >
      {editor && (
        <p className="with-icon browser-off">
          <MonitorOffIcon size={16} />
          <span>
            {WHY_NOT[editor.state]}
            {editor.state === "no_plan" && editor.upgradeUrl && (
              <>
                {" "}
                <a href={editor.upgradeUrl}>Upgrade your plan</a>
              </>
            )}
          </span>
        </p>
      )}
      <a className="button button-primary" href={DOWNLOAD_URL}>
        <span className="button-label">
          <DownloadIcon size={16} />
          Download Cilica
        </span>
      </a>
      <div className="card setup-card">
        <p className="eyebrow">Then sign in to this server</p>
        <ol className="steps">
          <li>
            <span>
              Open Cilica and choose <strong>Sign in</strong>.
            </span>
          </li>
          <li>
            <span>
              Enter this server's address:
              <ServerAddress />
            </span>
          </li>
          <li>
            <span>Approve the sign-in when your browser opens.</span>
          </li>
        </ol>
      </div>
      {dashboardUrl && (
        <Button onClick={() => location.assign(dashboardUrl)}>
          Open the admin dashboard
        </Button>
      )}
      <p className="aside account-line">
        Signed in as <strong>{user.email}</strong>.{" "}
        <button
          type="button"
          className="link-button"
          onClick={() => void signOut().finally(() => setUser(null))}
        >
          Sign out
        </button>
      </p>
    </Done>
  );
}

/** The server's address with a copy button, so it can be pasted into the app. */
function ServerAddress() {
  const address = location.origin;
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access can be refused; the address is still there to select by hand
    }
  };

  return (
    <div className="address">
      <code>{address}</code>
      <button
        type="button"
        className="icon-button"
        aria-label={copied ? "Copied" : "Copy address"}
        title={copied ? "Copied" : "Copy address"}
        onClick={() => void copy()}
      >
        {copied ? <CheckIcon size={16} /> : <CopyIcon size={16} />}
      </button>
      <span className="visually-hidden" role="status">
        {copied ? "Address copied" : ""}
      </span>
    </div>
  );
}
