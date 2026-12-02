import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { Actor, AuditLog } from "../audit/audit-log.ts";
import type { SecretBox } from "../crypto/secret-box.ts";
import type { Database } from "../db/database.ts";
import { job, webhookDelivery, webhookEndpoint } from "../db/schema/index.ts";
import { HttpError } from "../http/errors.ts";
import type { JobQueue } from "../jobs/queue.ts";
import type { Logger } from "../logger.ts";
import { PinnedHost } from "../net/pinned-host.ts";
import { resolveHost } from "../net/private-address.ts";

/** Every event the server can send (plan §14). Payloads carry ids and metadata, never content. */
export const EVENTS = [
  "account.created",
  "account.verified",
  "account.suspended",
  "account.restored",
  "account.deleted",
  "organization.member_added",
  "organization.member_removed",
  "entitlement.changed",
  "entitlement.expiring",
  "usage.threshold_reached",
  "usage.period_closed",
  "share.created",
  "share.deleted",
  "link.created",
  "link.disabled",
  "link.revoked",
  "link.reported",
  "remote_task.run_failed",
] as const;

export type EventType = (typeof EVENTS)[number];

/** Queue that delivers webhooks. */
const QUEUE = "webhooks.deliver";

/** Delivery attempts before a delivery is marked failed (roughly 35 to 70 minutes with the queue's backoff). */
const ATTEMPTS = 12;

/**
 * A new signing secret: `whsec_` and 24 random bytes in standard base64, which is what Standard
 * Webhooks libraries decode. 24 bytes make 32 characters with no padding.
 */
function newSigningSecret(): string {
  return `whsec_${Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64")}`;
}

/**
 * Outgoing webhooks (plan §14). Events are recorded as one delivery per subscribed endpoint and
 * sent by the job queue with retries. Each request is signed in the Standard Webhooks format
 * (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64 HMAC-SHA256>`), so receivers
 * can use any Standard Webhooks library to verify it.
 *
 * Endpoints must be public HTTPS addresses: the server refuses to call into private networks, so a
 * webhook can't be used to reach internal services. Self-hosters can allow private addresses with
 * `CILICA_WEBHOOKS_ALLOW_PRIVATE=true`, which also allows plain `http:` to those addresses only.
 */
export class Webhooks {
  constructor(
    private readonly db: Database,
    private readonly box: SecretBox,
    private readonly queue: JobQueue,
    private readonly audit: AuditLog,
    private readonly logger: Logger,
    private readonly allowPrivate: boolean,
  ) {}

  // ---------- Endpoints ---------- //

  /** Adds an endpoint. Returns its signing secret, shown only now. */
  async create(
    input: { url: string; events: EventType[]; description?: string },
    actor: Actor,
  ) {
    await this.assertDeliverable(input.url);
    const id = Bun.randomUUIDv7();
    const secret = newSigningSecret();
    const sealed = await this.box.seal(secret, `webhook:${id}`);
    await this.db.primary.transaction(async (tx) => {
      await tx.insert(webhookEndpoint).values({
        id,
        url: input.url,
        events: input.events,
        description: input.description ?? "",
        secret: sealed,
      });
      await this.audit.record(
        actor,
        {
          action: "webhook.create",
          targetType: "webhook",
          targetId: id,
          after: { url: input.url, events: input.events },
        },
        tx,
      );
    });
    return { id, secret };
  }

  /** Endpoints, without their secrets. */
  async list() {
    return this.db.primary
      .select({
        id: webhookEndpoint.id,
        url: webhookEndpoint.url,
        events: webhookEndpoint.events,
        description: webhookEndpoint.description,
        createdAt: webhookEndpoint.createdAt,
        disabledAt: webhookEndpoint.disabledAt,
      })
      .from(webhookEndpoint)
      .orderBy(desc(webhookEndpoint.createdAt));
  }

  /** Changes an endpoint's address, events or description. */
  async update(
    id: string,
    input: {
      url?: string;
      events?: EventType[];
      description?: string;
      enabled?: boolean;
    },
    actor: Actor,
  ): Promise<void> {
    if (input.url) await this.assertDeliverable(input.url);
    await this.db.primary.transaction(async (tx) => {
      const [row] = await tx
        .update(webhookEndpoint)
        .set({
          url: input.url,
          events: input.events,
          description: input.description,
          disabledAt:
            input.enabled === undefined
              ? undefined
              : input.enabled
                ? null
                : new Date(),
        })
        .where(eq(webhookEndpoint.id, id))
        .returning({ id: webhookEndpoint.id });
      if (!row) throw HttpError.notFound("There's no webhook with that id.");
      await this.audit.record(
        actor,
        {
          action: "webhook.update",
          targetType: "webhook",
          targetId: id,
          after: input,
        },
        tx,
      );
    });
  }

  /** Replaces an endpoint's signing secret. */
  async rotateSecret(id: string, actor: Actor): Promise<{ secret: string }> {
    const secret = newSigningSecret();
    const sealed = await this.box.seal(secret, `webhook:${id}`);
    await this.db.primary.transaction(async (tx) => {
      const [row] = await tx
        .update(webhookEndpoint)
        .set({ secret: sealed })
        .where(eq(webhookEndpoint.id, id))
        .returning({ id: webhookEndpoint.id });
      if (!row) throw HttpError.notFound("There's no webhook with that id.");
      await this.audit.record(
        actor,
        {
          action: "webhook.rotate_secret",
          targetType: "webhook",
          targetId: id,
        },
        tx,
      );
    });
    return { secret };
  }

  /** Removes an endpoint and its delivery history. */
  async remove(id: string, actor: Actor): Promise<void> {
    await this.db.primary.transaction(async (tx) => {
      const [row] = await tx
        .delete(webhookEndpoint)
        .where(eq(webhookEndpoint.id, id))
        .returning({ id: webhookEndpoint.id });
      if (!row) throw HttpError.notFound("There's no webhook with that id.");
      await this.audit.record(
        actor,
        { action: "webhook.delete", targetType: "webhook", targetId: id },
        tx,
      );
    });
  }

  /** Recent deliveries for an endpoint, newest first. */
  async deliveries(endpointId: string, limit = 50) {
    return this.db.primary
      .select()
      .from(webhookDelivery)
      .where(eq(webhookDelivery.endpointId, endpointId))
      .orderBy(desc(webhookDelivery.createdAt))
      .limit(Math.min(limit, 200));
  }

  /** Sends a delivery again, whatever its state. */
  async replay(deliveryId: string, actor: Actor): Promise<void> {
    // The delivery, its job and the audit entry go in together
    await this.db.primary.transaction(async (tx) => {
      const [row] = await tx
        .update(webhookDelivery)
        .set({ status: "pending" })
        .where(eq(webhookDelivery.id, deliveryId))
        .returning({
          id: webhookDelivery.id,
          endpointId: webhookDelivery.endpointId,
        });
      if (!row) throw HttpError.notFound("There's no delivery with that id.");
      await tx.insert(job).values({
        queue: QUEUE,
        // Sent as text and cast, because Drizzle and Bun.sql both JSON-encode a jsonb value and
        // the queue reads payloads with raw SQL, where a double-encoded one is a string
        payload: sql`${JSON.stringify({ deliveryId })}::text::jsonb`,
        maxAttempts: ATTEMPTS,
        fairnessKey: row.endpointId,
      });
      await this.audit.record(
        actor,
        {
          action: "webhook.replay",
          targetType: "webhook",
          targetId: row.endpointId,
          after: { deliveryId },
        },
        tx,
      );
    });
  }

  // ---------- Sending ---------- //

  /** Records an event for every enabled endpoint that wants it, and queues the deliveries. */
  async emit(type: EventType, data: Record<string, unknown>): Promise<void> {
    const endpoints = await this.db.primary
      .select({ id: webhookEndpoint.id })
      .from(webhookEndpoint)
      .where(
        and(
          isNull(webhookEndpoint.disabledAt),
          sql`${type} = ANY(${webhookEndpoint.events})`,
        ),
      );
    if (endpoints.length === 0) return;

    // One event id shared by every endpoint's delivery, so receivers can de-duplicate
    const eventId = Bun.randomUUIDv7();
    const payload = {
      id: eventId,
      type,
      createdAt: new Date().toISOString(),
      data,
    };
    const rows = await this.db.primary
      .insert(webhookDelivery)
      .values(
        endpoints.map((endpoint) => ({
          endpointId: endpoint.id,
          eventId,
          eventType: type,
          payload,
        })),
      )
      .returning({
        id: webhookDelivery.id,
        endpointId: webhookDelivery.endpointId,
      });
    for (const row of rows)
      await this.queue.enqueue(
        QUEUE,
        { deliveryId: row.id },
        { maxAttempts: ATTEMPTS, fairnessKey: row.endpointId },
      );
  }

  /** Registers the delivery worker. Call on nodes with the `worker` role. */
  registerWorker(): void {
    this.queue.register<{ deliveryId: string }>(
      QUEUE,
      (job) => this.deliver(job.payload.deliveryId, job.attempt),
      { concurrency: 16, leaseMs: 30_000 },
    );
  }

  /** Sends one delivery. Throws to retry; marks it failed after the last attempt. */
  private async deliver(deliveryId: string, attempt: number): Promise<void> {
    const [row] = await this.db.primary
      .select({ delivery: webhookDelivery, endpoint: webhookEndpoint })
      .from(webhookDelivery)
      .innerJoin(
        webhookEndpoint,
        eq(webhookEndpoint.id, webhookDelivery.endpointId),
      )
      .where(eq(webhookDelivery.id, deliveryId));
    if (!row || row.delivery.status === "succeeded" || row.endpoint.disabledAt)
      return;

    // Sign the exact bytes being sent
    const body = JSON.stringify(row.delivery.payload);
    const timestamp = Math.floor(Date.now() / 1000);
    const secret = await this.box.open(
      row.endpoint.secret,
      `webhook:${row.endpoint.id}`,
    );
    // Standard base64. Secrets made before it was used here are base64url, which Node's decoder
    // also accepts, so they keep signing the same way until rotated
    const key = Buffer.from(secret.slice("whsec_".length), "base64");
    const signature = new Bun.CryptoHasher("sha256", key)
      .update(`${row.delivery.eventId}.${timestamp}.${body}`)
      .digest("base64");

    let status: number | null = null;
    let error: string | null = null;
    try {
      // Check the address again at send time, since DNS can change, and send to what was checked
      const host = await this.assertDeliverable(row.endpoint.url);
      const response = await host.fetch(row.endpoint.url, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
        headers: {
          "content-type": "application/json",
          "user-agent": "Cilica-Webhooks/1",
          "webhook-id": row.delivery.eventId,
          "webhook-timestamp": String(timestamp),
          "webhook-signature": `v1,${signature}`,
        },
        body,
      });
      status = response.status;
      if (!response.ok)
        error = `The endpoint answered HTTP ${response.status}.`;
    } catch (cause) {
      error =
        cause instanceof HttpError
          ? cause.message
          : "The endpoint couldn't be reached.";
    }

    // Record the attempt
    const succeeded = error === null;
    const final = !succeeded && attempt >= ATTEMPTS;
    await this.db.primary
      .update(webhookDelivery)
      .set({
        attempts: attempt,
        lastStatus: status,
        lastError: error,
        status: succeeded ? "succeeded" : final ? "failed" : "pending",
        deliveredAt: succeeded ? new Date() : null,
      })
      .where(eq(webhookDelivery.id, deliveryId));
    if (!succeeded && !final) throw new Error(error ?? "delivery failed");
    if (final)
      this.logger.warn("webhook delivery gave up", {
        deliveryId,
        endpointId: row.endpoint.id,
      });
  }

  /**
   * Refuses URLs that aren't HTTPS or that point into private networks. With private addresses
   * allowed, plain `http:` is still only for private addresses: public receivers need HTTPS.
   * Returns the address pinned to the IP the check resolved, for sending to.
   */
  private async assertDeliverable(url: string): Promise<PinnedHost> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw HttpError.badRequest("That webhook address isn't a valid URL.");
    }
    const https = parsed.protocol === "https:";
    if (!https && (!this.allowPrivate || parsed.protocol !== "http:"))
      throw HttpError.badRequest("Webhook addresses must use https.");
    if (this.allowPrivate && https) return new PinnedHost(parsed, null);

    // Resolve the host: private addresses are refused, or with them allowed, required for http
    const { reach, address } = await resolveHost(parsed);
    if (reach === "unresolved")
      throw HttpError.badRequest("That webhook address doesn't resolve.");
    if (!this.allowPrivate && reach === "private")
      throw HttpError.badRequest(
        "Webhooks can't be sent to private network addresses.",
      );
    if (this.allowPrivate && reach !== "private")
      throw HttpError.badRequest(
        "Webhook addresses must use https, unless they're on a private network.",
      );
    return new PinnedHost(parsed, address);
  }
}
