import { useEffect, useState } from "react";
import {
  ApiError,
  getHome,
  getWebEditorStatus,
  type WebEditorStatus,
} from "../api.ts";
import { DownloadIcon } from "../icons.tsx";
import { withNext } from "../../paths.ts";
import { navigate } from "../router.ts";
import { Button, Loading, Notice, Step, useServer } from "../ui.tsx";

/** Where people get the desktop app. */
const DOWNLOAD_URL = "https://cilica.si";

/**
 * `/app` when the web editor can't open: the server serves this page instead of the editor and
 * it says why (turned off, not installed, or not in the person's plan, with the operator's
 * upgrade link when there is one). When the editor is open after all, it reloads into it. Admins
 * also see what to fix: a server with the setting on but no build says it's on and what's missing.
 */
export function WebEditorPage() {
  const server = useServer();
  const [status, setStatus] = useState<WebEditorStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dashboardUrl, setDashboardUrl] = useState<string | null>(null);

  useEffect(() => {
    getWebEditorStatus()
      .then((found) => {
        if (found.state === "ready") location.reload();
        else setStatus(found);

        // Admins get told what to change on the server
        if (found.state === "off" || found.state === "not_installed") {
          getHome()
            .then((home) => setDashboardUrl(home.dashboardUrl))
            .catch(() => setDashboardUrl(null));
        }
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
      <Step title="Couldn't open Cilica" art="browserOff">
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
        art="browserOff"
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
        <GetCilica primary={!status.upgradeUrl} />
      </Step>
    );
  }

  return (
    <Step
      title="The web editor isn't available here"
      lead={
        status.state === "off"
          ? `${server.name} has the web editor turned off. Use Cilica on your computer, or ask whoever runs the server.`
          : `The web editor is turned on for ${server.name}, but the server doesn't have it installed. Use Cilica on your computer, or ask whoever runs the server.`
      }
      art="browserOff"
    >
      {dashboardUrl && (
        <AdminHint state={status.state} dashboardUrl={dashboardUrl} />
      )}
      <GetCilica primary />
    </Step>
  );
}

/** The way out of every dead end here: the desktop app, as a button. */
function GetCilica({ primary = false }: { primary?: boolean }) {
  return (
    <a
      className={`button button-${primary ? "primary" : "secondary"}`}
      href={DOWNLOAD_URL}
    >
      <span className="button-label">
        <DownloadIcon size={16} />
        Get Cilica for your computer
      </span>
    </a>
  );
}

/** For admins: what to change so the web editor opens, and where. */
function AdminHint({
  state,
  dashboardUrl,
}: {
  state: WebEditorStatus["state"];
  dashboardUrl: string;
}) {
  const settings = `${dashboardUrl.replace(/\/$/, "")}/settings#webeditor`;
  return (
    <Notice tone="warning">
      {state === "off" ? (
        <>
          You're an admin here. Turn on the web editor in{" "}
          <a href={settings}>the dashboard's settings</a>.
        </>
      ) : (
        <>
          You're an admin here. The setting is on, but there's no build to
          serve: set <code>CILICA_WEB_EDITOR_DIR</code> to a folder with the web
          editor's build (one with <code>index.html</code>), or run a binary
          built with it, then restart the server.
        </>
      )}
    </Notice>
  );
}
