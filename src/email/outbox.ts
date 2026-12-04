import type { SecretBox } from "../crypto/secret-box.ts";
import type { JobQueue } from "../jobs/queue.ts";
import type { Email, Mailer } from "./mailer.ts";

/** The job queue name for outgoing email. */
const QUEUE = "email.send";

/** Sealing context for queued email, so a sealed payload can't be reused anywhere else. */
const CONTEXT = "job:email";

/**
 * Sends email through the job queue, so a slow or failing provider never blocks a request and
 * sends are retried with backoff.
 *
 * Queued emails contain invite and reset links and other one-time secrets, so the payload is sealed with
 * the server's `SecretBox` before it touches the database and opened only by the worker.
 */
export class EmailOutbox {
  constructor(
    private readonly queue: JobQueue,
    private readonly box: SecretBox,
  ) {}

  /** Queues an email for delivery. */
  async send(email: Email): Promise<void> {
    const sealed = await this.box.seal(JSON.stringify(email), CONTEXT);
    await this.queue.enqueue(QUEUE, { sealed }, { maxAttempts: 8 });
  }

  /** Registers the worker that delivers queued email. Call on nodes with the `worker` role. */
  registerWorker(mailer: Mailer): void {
    this.queue.register<{ sealed: string }>(
      QUEUE,
      async (job) => {
        const email = JSON.parse(
          await this.box.open(job.payload.sealed, CONTEXT),
        ) as Email;
        await mailer.send(email);
      },
      { concurrency: 8, leaseMs: 60_000 },
    );
  }
}
