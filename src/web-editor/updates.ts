import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { type Actor, type AuditLog, SYSTEM } from "../audit/audit-log.ts";
import type { Database } from "../db/database.ts";
import { job, webEditorInstall } from "../db/schema/index.ts";
import { HttpError } from "../http/errors.ts";
import type { JobQueue } from "../jobs/queue.ts";
import type { Logger } from "../logger.ts";
import type { Settings, SettingTx } from "../settings/settings.ts";
import type { BlobStore } from "../storage/blob-store.ts";
import { archiveKey, INSTALL_ROW, type WebEditorFiles } from "./files.ts";
import { ReleaseError, WebEditorReleases } from "./release.ts";

// ---------- Types ---------- //

/** The queue that installs and updates the web editor. */
export const UPDATE_QUEUE = "web-editor.sync";

/** The recurring check for a new release: every 6 hours at :47, like the desktop app's. */
const UPDATE_SCHEDULE = "47 */6 * * *";

/** A claim older than this is taken to belong to a node that died, and taken over. */
const CLAIM_MS = 10 * 60_000;

/** A start-up or turn-on check is skipped when the last one was this recent. */
const RECENT_CHECK_MS = 60 * 60_000;

/** Why an install or check runs. */
export type UpdateReason = "enable" | "check" | "schedule" | "startup";

/** What the last install or check came to. `message` says what went wrong, for the admin. */
export interface WebEditorResult {
  kind: "install" | "check";
  outcome: "installed" | "updated" | "up_to_date" | "failed";
  /** The version installed, updated to, or found up to date. */
  version?: string;
  message?: string;
  at: string;
}

/** The web editor as the dashboard shows it (`GET /api/admin/web-editor`). */
export interface WebEditorStatus {
  /** `folder`: served from `CILICA_WEB_EDITOR_DIR`, never downloaded or updated. */
  source: "folder" | "releases";
  enabled: boolean;
  enabledLockedBy?: string;
  autoUpdate: boolean;
  autoUpdateLockedBy?: string;
  installed: { version: string; installedAt: string | null } | null;
  /** When the server last asked GitHub for the latest release, and what it said. */
  checkedAt: string | null;
  latestVersion: string | null;
  /** Work in progress: a node installing or checking, or a request waiting for a worker. */
  working: {
    task: "install" | "check" | "waiting";
    since: string;
  } | null;
  result: WebEditorResult | null;
}

/** The services the updater works with. */
interface Parts {
  db: Database;
  settings: Settings;
  queue: JobQueue;
  blobs: BlobStore;
  audit: AuditLog;
  files: WebEditorFiles;
  releases: WebEditorReleases;
  logger: Logger;
}

// ---------- WebEditorUpdates ---------- //

/**
 * Installs the web editor from the app's GitHub releases and keeps it up to date, only while the
 * `webEditor.enabled` setting is on (and never when `CILICA_WEB_EDITOR_DIR` serves a folder).
 *
 * All the work runs as `web-editor.sync` jobs on worker nodes: turning the setting on queues one in
 * the same transaction, "Check for updates now" queues one, a schedule queues one every 6 hours,
 * and each worker queues one when it starts. A job claims the `web_editor_install` row first, so
 * only one node downloads at a time, wherever the jobs come from. An install finds the latest
 * release, downloads it, checks it against its published SHA-256 and its contents, writes the
 * archive to blob storage (shared by every node), then points the row at it, so every node swaps
 * to it within seconds (`WebEditorFiles`). A failed install with nothing installed turns the
 * setting back off, unless the environment fixes it.
 */
export class WebEditorUpdates {
  constructor(private readonly parts: Parts) {}

  /** Queues an install, in the same transaction, whenever the web editor is turned on. */
  watchSettings(): void {
    this.parts.settings.onChange(async ({ key, value }, tx) => {
      if (key !== "webEditor.enabled" || value !== true) return;
      if (this.parts.files.kind !== "releases") return;
      await this.queue(tx, "enable");
    });
  }

  /** Registers the job and its schedule, and queues a check on start. Call on worker nodes. */
  async registerWorker(): Promise<void> {
    const { queue, files } = this.parts;
    queue.register<{ reason?: UpdateReason }>(
      UPDATE_QUEUE,
      async (work, signal) => {
        await this.run(work.payload.reason ?? "schedule", signal);
      },
      { concurrency: 1, leaseMs: CLAIM_MS },
    );
    await queue.schedule("web-editor.updates", UPDATE_SCHEDULE, UPDATE_QUEUE, {
      reason: "schedule",
    });
    if (files.kind === "releases")
      await queue.enqueue(
        UPDATE_QUEUE,
        { reason: "startup" },
        { dedupeKey: "startup", maxAttempts: 1 },
      );
  }

  // ---------- What the dashboard sees and does ---------- //

  /** Where the web editor stands: settings, the installed release, work in progress, last result. */
  async status(): Promise<WebEditorStatus> {
    const { settings, db, files } = this.parts;
    const row = await this.row();

    // Work in progress: a fresh claim, or a request no worker has picked up yet
    let working: WebEditorStatus["working"] = null;
    if (row?.task && row.taskStartedAt && !this.stale(row.taskStartedAt)) {
      working = { task: row.task, since: row.taskStartedAt.toISOString() };
    } else {
      const [waiting] = await db.primary
        .select({ since: job.createdAt })
        .from(job)
        .where(eq(job.queue, UPDATE_QUEUE))
        .orderBy(job.createdAt)
        .limit(1);
      if (waiting)
        working = { task: "waiting", since: waiting.since.toISOString() };
    }

    return {
      source: files.kind,
      enabled: await settings.get("webEditor.enabled", { fresh: true }),
      enabledLockedBy: settings.lockedBy("webEditor.enabled"),
      autoUpdate: await settings.get("webEditor.autoUpdate", { fresh: true }),
      autoUpdateLockedBy: settings.lockedBy("webEditor.autoUpdate"),
      // A folder is served as it is; any release installed before stays unused
      installed:
        files.kind === "releases" && row?.version
          ? {
              version: row.version,
              installedAt: row.installedAt?.toISOString() ?? null,
            }
          : null,
      checkedAt: row?.checkedAt?.toISOString() ?? null,
      latestVersion: row?.latestVersion ?? null,
      working,
      result: (row?.result as WebEditorResult | null) ?? null,
    };
  }

  /**
   * Queues a check for a new release now (or the install, when the web editor is on but not
   * installed), as the admin asked. Audited as `web_editor.check`.
   */
  async checkNow(actor: Actor): Promise<void> {
    const { settings, files, db, audit } = this.parts;
    if (files.kind === "folder")
      throw HttpError.conflict(
        "The web editor is served from the folder in CILICA_WEB_EDITOR_DIR, so the server doesn't update it. Rebuild that folder instead.",
        "web_editor_folder",
      );
    if (!(await settings.get("webEditor.enabled", { fresh: true })))
      throw HttpError.conflict(
        "The web editor is off, so there's nothing to check. Turn it on first.",
        "web_editor_off",
      );
    await db.primary.transaction(async (tx) => {
      await this.queue(tx, "check");
      await audit.record(
        actor,
        { action: "web_editor.check", targetType: "web_editor" },
        tx,
      );
    });
  }

  // ---------- Installing and updating ---------- //

  /**
   * Does what the web editor needs now, as one `web-editor.sync` job: installs the latest release
   * when it's on but nothing is installed, otherwise checks for a newer one (when asked, or when
   * automatic updates are on) and installs it. Returns what happened, or `null` when there was
   * nothing to do (or another node is already on it). Errors finding or checking a release are
   * recorded in the result, never thrown.
   */
  async run(
    reason: UpdateReason,
    signal?: AbortSignal,
  ): Promise<WebEditorResult | null> {
    const { settings, files, blobs } = this.parts;
    if (files.kind !== "releases") return null;
    if (!(await settings.get("webEditor.enabled", { fresh: true })))
      return null;

    // Work out what's needed: an install from nothing (or a lost archive), or a check
    const row = await this.row();
    const installed =
      !!row?.version &&
      !!row.sha256 &&
      (await blobs.size(archiveKey(row.sha256))) !== null;
    let kind: "install" | "check" = "install";
    if (installed) {
      kind = "check";
      if (reason !== "check") {
        if (!(await settings.get("webEditor.autoUpdate", { fresh: true })))
          return null;
        const recent =
          row.checkedAt &&
          Date.now() - row.checkedAt.getTime() < RECENT_CHECK_MS;
        if (reason !== "schedule" && recent) return null;
      }
    }

    // One node at a time
    const claim = await this.claim(kind);
    if (!claim) return null;
    return this.attempt(
      kind,
      reason,
      claim,
      installed && row ? row : null,
      signal,
    );
  }

  /** Finds the latest release and installs it when it's needed; records how it went. */
  private async attempt(
    kind: "install" | "check",
    reason: UpdateReason,
    claim: string,
    current: { version: string | null; sha256: string | null } | null,
    signal?: AbortSignal,
  ): Promise<WebEditorResult> {
    const { releases, blobs, files, logger } = this.parts;
    let latestVersion: string | null = null;
    try {
      // Nothing to do when the installed release is the latest (never go back to an older one)
      const latest = await releases.latest(signal);
      latestVersion = latest.version;
      if (
        current?.version &&
        Bun.semver.order(latest.version, current.version) <= 0
      ) {
        const result = this.result(kind, "up_to_date", {
          version: current.version,
        });
        await this.finish(claim, { latestVersion, result }, (tx) =>
          reason === "check"
            ? this.parts.audit.record(
                SYSTEM,
                {
                  action: "web_editor.up_to_date",
                  targetType: "web_editor",
                  targetId: current.version!,
                },
                tx,
              )
            : Promise.resolve(),
        );
        return result;
      }

      // Download it, check it, and keep it where every node can read it
      const archive = await releases.download(latest, signal);
      await WebEditorReleases.contents(archive);
      try {
        await blobs.write(archiveKey(latest.sha256), archive);
      } catch (error) {
        logger.error("couldn't store the web editor archive", { error });
        throw new ReleaseError(
          "Couldn't save the web editor to the server's storage. Check the server can write to its storage (CILICA_STORAGE_DIR, or the S3 bucket), then try again.",
        );
      }

      // Point every node at it, and say so in the audit log
      const outcome = current ? "updated" : "installed";
      const result = this.result(kind, outcome, { version: latest.version });
      const done = await this.finish(
        claim,
        {
          version: latest.version,
          sha256: latest.sha256,
          size: archive.byteLength,
          installedAt: new Date(),
          latestVersion,
          result,
        },
        (tx) =>
          this.parts.audit.record(
            SYSTEM,
            {
              action: current ? "web_editor.update" : "web_editor.install",
              targetType: "web_editor",
              targetId: latest.version,
              before: { version: current?.version ?? null },
              after: { version: latest.version, sha256: latest.sha256 },
            },
            tx,
          ),
      );
      if (done) {
        // The archive it replaced is no longer needed (nodes that served it keep it in memory)
        if (current?.sha256 && current.sha256 !== latest.sha256)
          await blobs.delete(archiveKey(current.sha256)).catch((error) =>
            logger.warn("couldn't remove the old web editor archive", {
              error,
            }),
          );
        files.refresh();
        logger.info(
          current ? "updated the web editor" : "installed the web editor",
          { version: latest.version, from: current?.version ?? null },
        );
      }
      return result;
    } catch (error) {
      return this.failed(kind, reason, claim, latestVersion, error);
    }
  }

  /**
   * Records a failed install or check. A failed install with nothing installed turns the web
   * editor back off (unless the environment fixes it), so it's never on without a build.
   */
  private async failed(
    kind: "install" | "check",
    reason: UpdateReason,
    claim: string,
    latestVersion: string | null,
    error: unknown,
  ): Promise<WebEditorResult> {
    const { settings, audit, logger } = this.parts;

    // A message for the admin; anything unexpected stays in the log
    const message =
      error instanceof ReleaseError
        ? error.message
        : "Something unexpected went wrong. The server log has the details; try again, and if it keeps happening, check System.";
    if (error instanceof ReleaseError)
      logger.warn(
        kind === "install"
          ? "couldn't install the web editor"
          : "couldn't update the web editor",
        { reason, error },
      );
    else
      logger.error("web editor install failed unexpectedly", {
        reason,
        error,
      });

    // Record it, auditing anything an admin asked for or an install that didn't happen
    const result = this.result(kind, "failed", { message });
    await this.finish(
      claim,
      latestVersion ? { latestVersion, result } : { result },
      (tx) =>
        kind === "install" || reason === "check"
          ? audit.record(
              SYSTEM,
              {
                action:
                  kind === "install"
                    ? "web_editor.install_failed"
                    : "web_editor.update_failed",
                targetType: "web_editor",
                after: { message },
              },
              tx,
            )
          : Promise.resolve(),
    );

    // Never on without a build
    if (
      kind === "install" &&
      !settings.lockedBy("webEditor.enabled") &&
      (await settings.get("webEditor.enabled", { fresh: true }))
    )
      await settings.set("webEditor.enabled", false, SYSTEM);
    return result;
  }

  // ---------- The install row ---------- //

  /** The install row, or `undefined` before anything was ever installed or checked. */
  private async row() {
    const [row] = await this.parts.db.primary
      .select()
      .from(webEditorInstall)
      .where(eq(webEditorInstall.id, INSTALL_ROW));
    return row;
  }

  /** Claims the row for one install or check; returns the claim's id, or `null` when it's taken. */
  private async claim(task: "install" | "check"): Promise<string | null> {
    const id = Bun.randomUUIDv7();
    const now = new Date();
    const claimed = await this.parts.db.primary
      .insert(webEditorInstall)
      .values({
        id: INSTALL_ROW,
        task,
        taskId: id,
        taskStartedAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: webEditorInstall.id,
        set: { task, taskId: id, taskStartedAt: now, updatedAt: now },
        setWhere: or(
          isNull(webEditorInstall.task),
          lt(
            webEditorInstall.taskStartedAt,
            new Date(now.getTime() - CLAIM_MS),
          ),
        ),
      })
      .returning({ id: webEditorInstall.id });
    return claimed.length ? id : null;
  }

  /**
   * Writes the outcome and lets go of the claim, with `also` (the audit entry) in the same
   * transaction. Returns `false`, writing nothing, when another node took the claim over.
   */
  private async finish(
    claim: string,
    values: Partial<typeof webEditorInstall.$inferInsert>,
    also: (tx: SettingTx) => Promise<void>,
  ): Promise<boolean> {
    const done = await this.parts.db.primary.transaction(async (tx) => {
      const rows = await tx
        .update(webEditorInstall)
        .set({
          ...values,
          checkedAt: new Date(),
          task: null,
          taskId: null,
          taskStartedAt: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(webEditorInstall.id, INSTALL_ROW),
            eq(webEditorInstall.taskId, claim),
          ),
        )
        .returning({ id: webEditorInstall.id });
      if (rows.length) await also(tx);
      return rows.length > 0;
    });
    if (!done)
      this.parts.logger.warn(
        "another node took over the web editor install; this one's result was dropped",
      );
    return done;
  }

  // ---------- Helpers ---------- //

  /** Queues one `web-editor.sync` job inside `tx`, unless one is already waiting or running. */
  private async queue(tx: SettingTx, reason: UpdateReason): Promise<void> {
    await tx
      .insert(job)
      .values({
        queue: UPDATE_QUEUE,
        // As text cast to jsonb, so the queue's raw SQL reads an object, not a JSON string
        payload: sql`${JSON.stringify({ reason })}::text::jsonb`,
        dedupeKey: "sync",
        maxAttempts: 1,
      })
      .onConflictDoNothing();
  }

  /** Whether a claim started long enough ago to belong to a node that died. */
  private stale(startedAt: Date): boolean {
    return Date.now() - startedAt.getTime() > CLAIM_MS;
  }

  /** A result stamped with the time. */
  private result(
    kind: WebEditorResult["kind"],
    outcome: WebEditorResult["outcome"],
    details: { version?: string; message?: string },
  ): WebEditorResult {
    return { kind, outcome, ...details, at: new Date().toISOString() };
  }
}
