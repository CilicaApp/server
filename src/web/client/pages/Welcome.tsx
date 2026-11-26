import { useEffect, useState } from "react";
import {
  getSession,
  getWebEditorStatus,
  type SessionUser,
  signOut,
} from "../api.ts";
import { CheckIcon, CopyIcon } from "../icons.tsx";
import { safeNextPath, withNext } from "../../paths.ts";
import { navigate } from "../router.ts";
import { Button, Done, Loading, Step, useServer } from "../ui.tsx";

/** Where people get the desktop app. */
const DOWNLOAD_URL = "https://cilica.si";

/**
 * Where emailed links land: sign-in links for new accounts, email confirmation, and links that
 * no longer work. It points people to the desktop app, and to the web editor when their plan
 * includes it.
 */
export function WelcomePage({ params }: { params: URLSearchParams }) {
  const server = useServer();
  const next = safeNextPath(params.get("next"));
  const linkFailed = params.get("error") !== null;
  const [user, setUser] = useState<SessionUser | null | undefined>(undefined);
  const [editor, setEditor] = useState(false);

  useEffect(() => {
    getSession()
      .then(setUser)
      .catch(() => setUser(null));
  }, []);

  // Once signed in: whether Cilica also opens in this browser
  useEffect(() => {
    if (!user) return;
    getWebEditorStatus()
      .then((status) => setEditor(status.state === "ready"))
      .catch(() => setEditor(false));
  }, [user]);

  if (user === undefined) return <Loading />;

  // A link that expired or was already used
  if (linkFailed) {
    return (
      <Step
        title="That link didn't work"
        lead="It has expired or was already used. Links in our emails work once, for a short time. Sign in to get a new one."
      >
        <Button
          variant="primary"
          onClick={() => navigate(withNext("/signin", next), { replace: true })}
        >
          Sign in
        </Button>
      </Step>
    );
  }

  if (!user) {
    return (
      <Step
        title={`Welcome to ${server.name}`}
        lead="You're not signed in on this browser."
      >
        <Button
          variant="primary"
          onClick={() => navigate(withNext("/signin", next))}
        >
          Sign in
        </Button>
      </Step>
    );
  }

  // Back to what the person was doing, such as approving the desktop app
  if (next) {
    return (
      <Done title="You're signed in">
        <p className="lead">
          Your email is confirmed. Carry on where you left off.
        </p>
        <Button
          variant="primary"
          autoFocus
          onClick={() => navigate(next, { replace: true })}
        >
          Continue
        </Button>
      </Done>
    );
  }

  return (
    <Done title="You're in">
      <p className="lead">
        Your account on {server.name} is ready. Your notes live in the Cilica
        app{editor ? ", and you can open them in this browser too" : ""}.
      </p>
      {editor && (
        <Button variant="primary" onClick={() => location.assign("/app")}>
          Open Cilica in your browser
        </Button>
      )}
      <ol className="steps">
        <li>
          <a href={DOWNLOAD_URL}>Download Cilica</a>, or open it if you already
          have it.
        </li>
        <li>Choose Sign in, then enter this server's address:</li>
      </ol>
      <ServerAddress />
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
