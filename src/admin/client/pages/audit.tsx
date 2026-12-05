/**
 * Audit log: every admin and API action, newest first, as past-tense sentences with who, when,
 * from where, and the values before and after. Entries can't be edited or deleted.
 */
import { useState } from "react";
import { api, withQuery } from "../api.ts";
import { initials, time, timestamp, date } from "../format.ts";
import { useLoad } from "../hooks.ts";
import { followLink, navigate } from "../../../web/client/router.ts";
import { Button, State, TextField } from "../ui/controls.tsx";
import { Icon } from "../ui/icons.tsx";
import { Panel } from "../ui/layout.tsx";
import { TableFooter } from "../ui/table.tsx";
import type { AuditEvent } from "./types.ts";

/** One page of the log, with names for the people and service accounts in it. */
export interface AuditPage {
  events: AuditEvent[];
  names: Record<string, string>;
}

/** The verb for each action, in the past tense. Unknown actions fall back to their own words. */
const VERBS: Record<string, string> = {
  "account.create": "created the account",
  "account.update": "changed the account",
  "account.suspend": "suspended",
  "account.restore": "restored",
  "account.sign_out_everywhere": "signed out everywhere",
  "account.delete": "deleted the account",
  "account.reset_two_factor": "reset two-factor for",
  "account.resend_verification": "resent the verification email to",
  "account.export": "exported the metadata of",
  "setting.update": "changed the setting",
  "plan.create": "created the plan",
  "plan.update": "changed the plan",
  "plan.set_default": "made the default plan",
  "plan.archive": "archived the plan",
  "entitlement.grant": "granted a plan to",
  "entitlement.revoke": "removed a plan from",
  "organization.create": "created the organisation",
  "organization.delete": "deleted the organisation",
  "organization.add_member": "added a member to",
  "organization.remove_member": "removed a member from",
  "service_account.create": "created the service account",
  "service_account.disable": "disabled the service account",
  "api_key.create": "made an API key for",
  "api_key.revoke": "revoked an API key of",
  "webhook.create": "added the webhook",
  "webhook.update": "changed the webhook",
  "webhook.delete": "removed the webhook",
  "webhook.rotate_secret": "rotated the signing secret of",
  "webhook.replay": "replayed a delivery to",
  "job.retry": "retried the job",
  "web_editor.check": "asked for a check for web editor updates",
  "web_editor.install": "installed the web editor",
  "web_editor.update": "updated the web editor to",
  "web_editor.up_to_date": "found the web editor up to date at",
  "web_editor.install_failed": "couldn't install the web editor",
  "web_editor.update_failed": "couldn't update the web editor",
  "ai_provider.create": "added the AI provider",
  "ai_provider.update": "changed the AI provider",
  "ai_provider.delete": "removed the AI provider",
  "ai_provider.set_key": "replaced the API key of",
  "ai_provider.remove_key": "removed the API key of",
  "ai_model.create": "added the AI model",
  "ai_model.update": "changed the AI model",
  "ai_model.delete": "removed the AI model",
  "transcription_provider.create": "added the transcription provider",
  "transcription_provider.update": "changed the transcription provider",
  "transcription_provider.delete": "removed the transcription provider",
  "transcription_provider.set_key": "replaced the API key of",
  "transcription_provider.remove_key": "removed the API key of",
  "device.approve": "approved a device for",
  "device.revoke": "removed a device from",
  "device.removal_signed": "signed an earlier device removal for",
  "device.recover": "recovered access for",
  "keys.initialize": "set up encryption for",
  "recovery.replace": "replaced the recovery key of",
  "space.rotate": "rotated the keys of a space of",
  "keys.rotate": "rotated the account keys of",
  "passkey.unlock_add": "added a passkey that unlocks notes:",
  "passkey.remove": "removed the passkey",
  "share.create": "shared the note",
  "share.stop": "stopped sharing the note",
  "share.invite": "invited someone to the note",
  "share.person_add": "added someone to the note",
  "share.person_remove": "removed someone from the note",
  "share.leave": "left the note",
  "share.role": "changed someone's role in the note",
  "share.rotate": "rotated the keys of the note",
  "share.transfer": "handed over the note",
  "link.create": "turned on a link to",
  "link.role": "changed what the link allows:",
  "link.disable": "turned off the link",
  "link.revoke": "revoked the link",
  "remote_tasks.runner_key.rotate": "gave the task runner a new key:",
  "remote_tasks.task.delete": "stopped the remote task",
};

/** Where a target opens, when it has a page. */
function targetPath(event: AuditEvent): string | null {
  if (!event.targetId) return null;
  if (event.targetType === "user") return `/admin/accounts/${event.targetId}`;
  if (event.targetType === "organization")
    return `/admin/organisations/${event.targetId}`;
  return null;
}

/** The entries as a list. `compact` leaves out the meta line and diffs (the overview's panel). */
export function AuditList({
  data,
  compact,
}: {
  data: AuditPage;
  compact?: boolean;
}) {
  if (data.events.length === 0)
    return (
      <div className="panel-body">
        <p className="quiet-note">
          No entries yet. Every change made here or through the management API
          is recorded.
        </p>
      </div>
    );
  return (
    <ul className="audit">
      {data.events.map((event) => {
        const actor =
          event.actorType === "system"
            ? "The server"
            : (event.actorId && data.names[event.actorId]) ||
              (event.actorType === "service"
                ? "A service account"
                : "An admin");
        const target = event.targetId
          ? (data.names[event.targetId] ?? event.targetId)
          : null;
        const path = targetPath(event);
        const verb = VERBS[event.action] ?? event.action.replace(/[._]/g, " ");
        return (
          <li key={event.id}>
            <span
              className={`avatar ${event.actorType === "service" ? "avatar-svc" : ""}`.trim()}
              aria-hidden="true"
            >
              {event.actorType === "system" ? "S" : initials(actor)}
            </span>
            <div className="line">
              <b>{actor}</b> {verb}{" "}
              {target &&
                (path ? (
                  <a href={path} onClick={followLink}>
                    {target}
                  </a>
                ) : (
                  <span
                    className={target === event.targetId ? "mono" : undefined}
                  >
                    {target}
                  </span>
                ))}
            </div>
            <span className="when" title={timestamp(event.at)}>
              {compact
                ? time(event.at)
                : `${date(event.at)}, ${time(event.at)}`}
            </span>
            {!compact && (
              <div className="meta">
                {event.ip && (
                  <span>
                    <Icon name="globe" />
                    {event.ip}
                  </span>
                )}
                <span>
                  {event.actorType === "service"
                    ? "api v1"
                    : event.actorType === "system"
                      ? "server"
                      : "dashboard"}
                </span>
                <span>{event.id}</span>
              </div>
            )}
            {!compact && <Diff before={event.before} after={event.after} />}
          </li>
        );
      })}
    </ul>
  );
}

/** Before and after, field by field. Secrets arrive already redacted by the server. */
function Diff({
  before,
  after,
}: {
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}) {
  const keys = [
    ...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]),
  ];
  if (keys.length === 0) return null;
  const show = (value: unknown) =>
    value === undefined
      ? "—"
      : typeof value === "string"
        ? value
        : JSON.stringify(value);
  return (
    <div className="diff">
      {keys.map((key) => (
        <div className="diff-row" key={key}>
          <span className="f">{key}</span>
          <span>
            {before && key in before && (
              <>
                <del>{show(before[key])}</del>
                {after && key in after && " → "}
              </>
            )}
            {after && key in after && <ins>{show(after[key])}</ins>}
          </span>
        </div>
      ))}
    </div>
  );
}

/** The audit log tab of Activity, filterable by actor and object, exportable as JSON Lines. */
export function AuditLog({ params }: { params: URLSearchParams }) {
  const [cursors, setCursors] = useState<string[]>([]);
  const actorId = params.get("actor") ?? "";
  const targetId = params.get("object") ?? "";
  const [actorField, setActorField] = useState(actorId);
  const [objectField, setObjectField] = useState(targetId);
  const before = cursors[cursors.length - 1];
  const log = useLoad(
    () =>
      api.get<AuditPage>(
        withQuery("/audit", { actorId, targetId, before, limit: 50 }),
      ),
    [actorId, targetId, before],
  );

  const apply = () => {
    setCursors([]);
    navigate(
      withQuery("/admin/activity", {
        actor: actorField.trim(),
        object: objectField.trim(),
      }),
      { replace: true },
    );
  };

  const exportLines = () => {
    if (!log.data) return;
    const text = log.data.events
      .map((event) => JSON.stringify(event))
      .join("\n");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(
      new Blob([`${text}\n`], { type: "application/x-ndjson" }),
    );
    link.download = `cilica-audit-${new Date().toISOString().slice(0, 10)}.jsonl`;
    link.click();
    URL.revokeObjectURL(link.href);
  };

  const events = log.data?.events ?? [];
  return (
    <>
      <div className="tab-head">
        <p>
          Every admin and API action. Entries can't be edited or deleted. Times
          are UTC.
        </p>
        <Button icon="download" onClick={exportLines} disabled={!events.length}>
          Export these entries
        </Button>
      </div>
      <Panel flush>
        <form
          className="toolbar"
          onSubmit={(event) => {
            event.preventDefault();
            apply();
          }}
        >
          <TextField
            icon="search"
            data-page-search
            aria-label="Filter by actor ID"
            placeholder="Actor ID"
            value={actorField}
            onChange={(event) => setActorField(event.target.value)}
          />
          <TextField
            icon="filter"
            aria-label="Filter by object ID"
            placeholder="Object ID (account, organisation…)"
            value={objectField}
            onChange={(event) => setObjectField(event.target.value)}
          />
          <Button type="submit" size="sm">
            Apply
          </Button>
          {(actorId || targetId) && (
            <Button
              kind="quiet"
              size="sm"
              onClick={() => {
                setActorField("");
                setObjectField("");
                setCursors([]);
                navigate("/admin/activity", { replace: true });
              }}
            >
              Clear filters
            </Button>
          )}
        </form>
        {log.error && log.data && (
          <div className="panel-alert">
            <div className="alert a-warning">
              <Icon name="warn" />
              <div className="d">
                Showing entries from {log.loadedAt && time(log.loadedAt)}.
                Couldn't refresh: {log.error}
              </div>
              <span />
            </div>
          </div>
        )}
        {log.error && !log.data ? (
          <State
            icon="alert"
            bad
            title="Couldn't load the audit log"
            actions={
              <Button size="sm" icon="retry" onClick={log.reload}>
                Try again
              </Button>
            }
          >
            {log.error}
          </State>
        ) : log.data && events.length === 0 && (actorId || targetId) ? (
          <State icon="search" title="No entries match these filters">
            Check the ID, or clear the filters to see everything.
          </State>
        ) : (
          log.data && <AuditList data={log.data} />
        )}
        <TableFooter
          summary={`${events.length} entries on this page`}
          onPrevious={
            cursors.length ? () => setCursors(cursors.slice(0, -1)) : undefined
          }
          onNext={
            events.length === 50
              ? () => setCursors([...cursors, events[events.length - 1]!.id])
              : undefined
          }
        />
      </Panel>
    </>
  );
}
