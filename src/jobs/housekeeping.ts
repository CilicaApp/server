import type { Services } from "../services.ts";

/**
 * Small, continuous clean-up jobs (plan §15, "Housekeeping as jobs"). Each runs on a schedule in
 * small batches rather than as one large sweep, and is safe to run on any worker.
 */
export class Housekeeping {
  constructor(private readonly services: Services) {}

  /** Registers the handlers and their schedules. Call on nodes with the `worker` role. */
  async register(): Promise<void> {
    const { queue, sync, keys, relays, metering, sharing, logger } =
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

    // Device approval requests that ended
    queue.register("housekeeping.approvals", () => keys.sweepApprovals());
    await queue.schedule(
      "housekeeping.approvals",
      "23 * * * *",
      "housekeeping.approvals",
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
  }
}
