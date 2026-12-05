import type { Services } from "../services.ts";
import { BLOB_CHECK_QUEUE, type BlobCheck } from "../sync/sync.ts";

/**
 * Small, continuous clean-up jobs (plan §15, "Housekeeping as jobs"). Most run on a schedule in
 * small batches rather than as one large sweep; each is safe to run on any worker.
 */
export class Housekeeping {
  constructor(private readonly services: Services) {}

  /** Registers the handlers and their schedules. Call on nodes with the `worker` role. */
  async register(): Promise<void> {
    const { queue, sync, passwords, relays, metering, sharing, logger } =
      this.services;

    // Uploads that were started but never finished
    queue.register("housekeeping.blobs", async () => {
      const removed = await sync.sweepPendingBlobs();
      if (removed > 0)
        logger.info("removed unfinished uploads", { count: removed });
    });
    await queue.schedule(
      "housekeeping.blobs",
      "17 * * * *",
      "housekeeping.blobs",
    );

    // Uploads checked again once nobody can write to them: after their links expire where blob
    // storage can't cap them itself, and after a sweep
    queue.register<BlobCheck>(BLOB_CHECK_QUEUE, async (job) => {
      const removed = await sync.checkBlob(job.payload);
      if (removed)
        logger.warn("removed an upload's bytes", {
          blobId: job.payload.blobId,
          reason: removed,
        });
    });

    // Password sign-ins that were started but never finished, and proofs never used
    queue.register("housekeeping.passwordTickets", async () => {
      const removed = await passwords.sweep();
      if (removed > 0)
        logger.info("removed expired password sign-in steps", {
          count: removed,
        });
    });
    await queue.schedule(
      "housekeeping.passwordTickets",
      "23 * * * *",
      "housekeeping.passwordTickets",
    );

    // Key relays between the app and a browser that expired (they hold sealed keys, so often)
    queue.register("housekeeping.relays", async () => {
      const removed = await relays.sweep();
      if (removed > 0)
        logger.info("removed expired key relays", { count: removed });
    });
    await queue.schedule(
      "housekeeping.relays",
      "*/5 * * * *",
      "housekeeping.relays",
    );

    // Invites to shared notes that passed their date
    queue.register("housekeeping.invites", async () => {
      const closed = await sharing.sweepInvites();
      if (closed > 0) logger.info("closed expired invites", { count: closed });
    });
    await queue.schedule(
      "housekeeping.invites",
      "29 * * * *",
      "housekeeping.invites",
    );

    // Usage ledger partitions for the coming months, created well before they're needed
    queue.register("housekeeping.usagePartitions", () =>
      metering.ensurePartitions(),
    );
    await queue.schedule(
      "housekeeping.usagePartitions",
      "41 3 * * *",
      "housekeeping.usagePartitions",
    );

    // Secrets not sealed with the current key are sealed again: on start during a master key
    // rotation, then hourly (which also moves Better Auth values an earlier build labelled
    // differently onto the current key's version, rotation or not)
    queue.register(RESEAL_QUEUE, () => this.reseal(), {
      concurrency: 1,
      leaseMs: 30 * 60_000,
    });
    await queue.schedule(RESEAL_QUEUE, "53 * * * *", RESEAL_QUEUE);
    if (this.services.config.previousMasterKey)
      await queue.enqueue(RESEAL_QUEUE, {}, { dedupeKey: "startup" });
  }

  /** Re-seals everything not sealed with the current key, and says when a rotation is done. */
  private async reseal(): Promise<void> {
    const { config, reseal, logger } = this.services;
    const result = await reseal.run();
    if (!config.previousMasterKey) {
      if (result.failed > 0)
        logger.warn("some secrets can't be opened with the master key", {
          failed: result.failed,
        });
      return;
    }
    if (result.failed === 0)
      logger.info(
        "every secret is sealed with the current master key; CILICA_MASTER_KEY_PREVIOUS can be removed once every node runs with the new key",
      );
    else
      logger.warn(
        "some secrets couldn't be re-sealed; keep CILICA_MASTER_KEY_PREVIOUS until they're fixed or removed",
        { failed: result.failed },
      );
  }
}

/** The queue that re-seals secrets after a master key rotation. */
const RESEAL_QUEUE = "housekeeping.reseal";
