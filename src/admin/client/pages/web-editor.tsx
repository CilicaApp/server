/**
 * The web editor section of Services: turning it on (the server then downloads the latest release
 * from GitHub, while the switch shows it's working), keeping it up to date, checking for a new
 * release by hand, and the installed version with when the server last checked. Changes apply at
 * once, without the save bar, because turning it on starts work on the server. Reads
 * `GET /api/admin/web-editor` and asks again every second while something is in progress.
 */
import { type ReactNode, useEffect, useId, useState } from "react";
import { api } from "../api.ts";
import { ago, date, timestamp } from "../format.ts";
import { useLoad } from "../hooks.ts";
import { Badge, Button, LockedField, Switch } from "../ui/controls.tsx";
import { Icon } from "../ui/icons.tsx";
import { useToast } from "../ui/overlays.tsx";
import { Notice, SectionError } from "./common.tsx";
import type { WebEditorStatus } from "./types.ts";

/** How often the section asks again while the server is working. */
const POLL_MS = 1000;

/** After this long without a worker picking a request up, the section says so. */
const WAITING_HINT_MS = 30_000;

/** What the admin asked for and is waiting on; `sent` once the server took the request. */
type Asked = { what: "enable" | "check"; sent: number | null };

/** The web editor section. */
export function WebEditorSection({ writable }: { writable: boolean }) {
  const toast = useToast();
  const status = useLoad(() => api.get<WebEditorStatus>("/web-editor"), []);
  const [asked, setAsked] = useState<Asked | null>(null);
  const [savingAuto, setSavingAuto] = useState(false);
  const labelId = useId();
  const statusId = useId();
  const autoId = useId();
  const versionId = useId();
  const data = status.data;
  const working = !!data?.working;

  // While the server works on it, look again every second
  useEffect(() => {
    if (!working && !asked) return;
    const timer = setTimeout(status.reload, POLL_MS);
    return () => clearTimeout(timer);
  }, [working, asked, status.loadedAt]);

  // Once the server has finished what was asked, settle: the section itself shows how it went
  useEffect(() => {
    if (!asked?.sent || !data || working) return;
    if (!status.loadedAt || status.loadedAt.getTime() < asked.sent) return;
    setAsked(null);
  }, [data, status.loadedAt]);

  if (status.error && !data)
    return <SectionError message={status.error} onRetry={status.reload} />;
  if (!data)
    return (
      <div className="panel spanel">
        <div className="srow">
          <div className="sk w-l" />
        </div>
        <div className="srow">
          <div className="sk w-m" />
        </div>
      </div>
    );

  const folder = data.source === "folder";

  // ---------- Changes ---------- //

  /** Turns the web editor on or off. On, without a release, the server starts installing one. */
  const turn = async (on: boolean) => {
    const installs = on && !folder && !data.installed;
    if (installs) setAsked({ what: "enable", sent: null });
    try {
      await api.put("/settings/webEditor.enabled", { value: on });
      if (installs) setAsked({ what: "enable", sent: Date.now() });
      status.reload();
    } catch (error) {
      setAsked(null);
      toast({
        title: on
          ? "Couldn't turn on the web editor"
          : "Couldn't turn off the web editor",
        detail: (error as Error).message,
        tone: "danger",
      });
    }
  };

  /** Turns automatic updates on or off. */
  const setAutoUpdate = async (on: boolean) => {
    setSavingAuto(true);
    try {
      await api.put("/settings/webEditor.autoUpdate", { value: on });
      status.reload();
    } catch (error) {
      toast({
        title: "Couldn't change automatic updates",
        detail: (error as Error).message,
        tone: "danger",
      });
    } finally {
      setSavingAuto(false);
    }
  };

  /** Asks the server to check GitHub now (or install, when it's on but not installed). */
  const check = async () => {
    setAsked({ what: "check", sent: null });
    try {
      await api.post("/web-editor/check");
      setAsked({ what: "check", sent: Date.now() });
      status.reload();
    } catch (error) {
      setAsked(null);
      toast({
        title: "Couldn't check for updates",
        detail: (error as Error).message,
        tone: "danger",
      });
    }
  };

  // ---------- What to show ---------- //

  const turningOn =
    !folder &&
    !data.installed &&
    (asked?.what === "enable" || (data.enabled && working));
  const checking =
    !turningOn && (asked?.what === "check" || data.working?.task === "check");
  const result = data.result;
  const installFailed =
    !folder &&
    !turningOn &&
    !data.installed &&
    result?.kind === "install" &&
    result.outcome === "failed";
  const notInstalled =
    !folder && !turningOn && !installFailed && data.enabled && !data.installed;
  const waitingLong =
    data.working?.task === "waiting" &&
    Date.now() - new Date(data.working.since).getTime() > WAITING_HINT_MS;
  const showUpdates = !folder && data.enabled && !!data.installed;
  const retry = writable ? (
    <Button
      size="sm"
      icon="retry"
      onClick={() => void (data.enabled ? check() : turn(true))}
    >
      Try again
    </Button>
  ) : undefined;

  /** The switch, or the locked value when the environment sets it. */
  const toggle = (
    checked: boolean,
    lockedBy: string | undefined,
    props: {
      labelledBy: string;
      describedBy?: string;
      busy?: boolean;
      disabled?: boolean;
      onChange(on: boolean): void;
    },
  ): ReactNode =>
    lockedBy ? (
      <LockedField
        labelledBy={props.labelledBy}
        variable={lockedBy}
        value={checked ? "On" : "Off"}
      />
    ) : (
      <Switch
        checked={checked}
        labelledBy={props.labelledBy}
        describedBy={props.describedBy}
        busy={props.busy}
        disabled={!writable || props.disabled}
        onChange={props.onChange}
      />
    );

  return (
    <div className="spanels">
      <div className="panel spanel">
        {/* On or off, and installing */}
        <div
          className={`srow ${data.enabledLockedBy ? "srow-locked" : "srow-switch"}`}
        >
          <div className="srow-text">
            <div className="lbl-row">
              <span className="lbl" id={labelId}>
                Web editor
              </span>
              {data.enabledLockedBy && (
                <Badge tone="neutral" icon="lock" inline>
                  Set by environment
                </Badge>
              )}
            </div>
            <div className="d">
              {folder
                ? "Let people whose plan includes it use Cilica in their browser at /app. Turning it off stops browsers that are already signed in, too."
                : "Let people whose plan includes it use Cilica in their browser at /app. Turning it on downloads the latest release from GitHub; turning it off stops browsers that are already signed in, too."}
              {!data.enabled &&
                data.installed &&
                ` Version ${data.installed.version} stays installed for shared links and for unlocking with a passkey, without updates.`}
            </div>
            <p className="srow-status" id={statusId} aria-live="polite">
              {turningOn
                ? waitingLong
                  ? "Waiting for a worker to start the download. Installs run on a node with the worker role; if none is running, check System."
                  : "Turning on… Finding the latest release on GitHub and downloading it."
                : ""}
            </p>
          </div>
          <div className="srow-control">
            {toggle(data.enabled || turningOn, data.enabledLockedBy, {
              labelledBy: labelId,
              describedBy: statusId,
              busy: turningOn,
              onChange: (on) => void turn(on),
            })}
          </div>
          {installFailed && (
            <Notice tone="danger" icon="alert" action={retry}>
              <b>Couldn't turn on the web editor.</b> {result.message}
            </Notice>
          )}
          {notInstalled && (
            <Notice tone="warning" icon="warn" action={retry}>
              The web editor is on, but it isn't installed yet, so /app explains
              that instead of opening.
            </Notice>
          )}
          {folder && (
            <Notice tone="info" icon="info">
              This server serves the build in the folder set by{" "}
              <code>CILICA_WEB_EDITOR_DIR</code>, so it doesn't download or
              update the web editor. Rebuild that folder to change it.
            </Notice>
          )}
        </div>

        {/* Automatic updates */}
        {showUpdates && (
          <div
            className={`srow ${data.autoUpdateLockedBy ? "srow-locked" : "srow-switch"}`}
          >
            <div className="srow-text">
              <div className="lbl-row">
                <span className="lbl" id={autoId}>
                  Keep the web editor up to date
                </span>
                {data.autoUpdateLockedBy && (
                  <Badge tone="neutral" icon="lock" inline>
                    Set by environment
                  </Badge>
                )}
              </div>
              <div className="d">
                Checks GitHub for a new release every 6 hours and installs it.
                People get it the next time they open /app.
              </div>
            </div>
            <div className="srow-control">
              {toggle(data.autoUpdate, data.autoUpdateLockedBy, {
                labelledBy: autoId,
                disabled: savingAuto,
                onChange: (on) => void setAutoUpdate(on),
              })}
            </div>
          </div>
        )}

        {/* The installed version, checking by hand, and how the last check went */}
        {showUpdates && data.installed && (
          <div className="srow srow-version">
            <div className="srow-text">
              <div className="lbl-row">
                <span className="lbl" id={versionId}>
                  Installed version
                </span>
                <span className="mono">{data.installed.version}</span>
              </div>
              <div className="d">
                {data.installed.installedAt && (
                  <>
                    Installed{" "}
                    <span title={timestamp(data.installed.installedAt)}>
                      {date(data.installed.installedAt)}
                    </span>
                    .{" "}
                  </>
                )}
                Last checked{" "}
                {data.checkedAt ? (
                  <span title={timestamp(data.checkedAt)}>
                    {ago(data.checkedAt).toLowerCase()}
                  </span>
                ) : (
                  "never"
                )}
                .
              </div>
            </div>
            <div className="srow-control">
              {writable && (
                <Button
                  icon="retry"
                  busy={checking}
                  busyLabel="Checking"
                  aria-describedby={versionId}
                  onClick={() => void check()}
                >
                  Check for updates now
                </Button>
              )}
              <p className="srow-result" aria-live="polite">
                {!checking &&
                  result?.kind === "check" &&
                  result.outcome !== "failed" && (
                    <>
                      <Icon name="ok" />
                      <span title={timestamp(result.at)}>
                        {result.outcome === "updated"
                          ? `Updated to ${result.version}`
                          : `Up to date (version ${result.version})`}
                      </span>
                    </>
                  )}
              </p>
            </div>
            {!checking &&
              result?.kind === "check" &&
              result.outcome === "failed" && (
                <Notice
                  tone="danger"
                  icon="alert"
                  action={
                    writable ? (
                      <Button
                        size="sm"
                        icon="retry"
                        onClick={() => void check()}
                      >
                        Try again
                      </Button>
                    ) : undefined
                  }
                >
                  <b>
                    {data.latestVersion &&
                    data.latestVersion !== data.installed.version
                      ? `Couldn't update the web editor to ${data.latestVersion}.`
                      : "Couldn't check for updates."}
                  </b>{" "}
                  {result.message} Version {data.installed.version} is still
                  being served.
                </Notice>
              )}
          </div>
        )}

        <div className="spanel-foot">
          <span>Changes apply as soon as you make them.</span>
          <code title="Also available as PUT /api/admin/settings/webEditor.enabled, GET /api/admin/web-editor and POST /api/admin/web-editor/check">
            webEditor.*
          </code>
        </div>
      </div>
    </div>
  );
}
