import { useEffect, useState } from "react";
import { ApiError, getWebEditorStatus, type WebEditorStatus } from "../api.ts";
import { withNext } from "../../paths.ts";
import { navigate } from "../router.ts";
import { Button, Loading, Notice, Step, useServer } from "../ui.tsx";

/** Where people get the desktop app. */
const DOWNLOAD_URL = "https://cilica.si";

/**
 * `/app` when the web editor can't open: the server serves this page instead of the editor and
 * it says why (turned off, not installed, or not in the person's plan, with the operator's
 * upgrade link when there is one). When the editor is open after all, it reloads into it.
 */
export function WebEditorPage() {
  const server = useServer();
  const [status, setStatus] = useState<WebEditorStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getWebEditorStatus()
      .then((found) => {
        if (found.state === "ready") location.reload();
        else setStatus(found);
      })
      .catch((caught) => {
        if (caught instanceof ApiError && caught.status === 401) {
          navigate(withNext("/signin", "/app"), { replace: true });
        } else {
          setError(
            caught instanceof ApiError ? caught.message : String(caught),
          );
        }
      });
  }, []);

  if (error) {
    return (
      <Step title="Couldn't open Cilica">
        <Notice>{error}</Notice>
        <Button variant="primary" onClick={() => location.reload()}>
          Try again
        </Button>
      </Step>
    );
  }
  if (!status || status.state === "ready") return <Loading />;

  if (status.state === "no_plan") {
    return (
      <Step
        title="Your plan doesn't include the web editor"
        lead={`To use Cilica in your browser on ${server.name}, upgrade your plan. Your notes are still on your computer, in the Cilica app.`}
      >
        {status.upgradeUrl ? (
          <Button
            variant="primary"
            onClick={() => location.assign(status.upgradeUrl as string)}
          >
            Upgrade your plan
          </Button>
        ) : (
          <p className="aside">
            Ask whoever runs {server.name} about a plan with the web editor.
          </p>
        )}
        <p className="aside">
          <a href={DOWNLOAD_URL}>Get Cilica for your computer</a>
        </p>
      </Step>
    );
  }

  return (
    <Step
      title="The web editor isn't available here"
      lead={
        status.state === "off"
          ? `${server.name} has the web editor turned off. Use Cilica on your computer, or ask whoever runs the server.`
          : `${server.name} doesn't have the web editor installed. Use Cilica on your computer, or ask whoever runs the server.`
      }
    >
      <p className="aside">
        <a href={DOWNLOAD_URL}>Get Cilica for your computer</a>
      </p>
    </Step>
  );
}
