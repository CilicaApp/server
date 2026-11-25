import { afterAll, describe, expect, test } from "bun:test";
import { JobQueue } from "../src/jobs/queue.ts";
import { Logger } from "../src/logger.ts";
import { createTestServer } from "./harness.ts";

const { services } = await createTestServer();
const logger = new Logger({ level: "error", sink: () => undefined });
afterAll(() => services.close());

/** Waits until `check` passes or the timeout runs out. */
async function eventually(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await Bun.sleep(25);
  }
}

describe("JobQueue", () => {
  test("runs jobs and drops duplicates", async () => {
    const queue = new JobQueue(services.db.sql, logger);
    const seen: string[] = [];
    queue.register<{ value: string }>("test.run", async (job) => {
      seen.push(job.payload.value);
    });

    expect(
      await queue.enqueue("test.run", { value: "a" }, { dedupeKey: "one" }),
    ).toBeString();
    expect(
      await queue.enqueue("test.run", { value: "b" }, { dedupeKey: "one" }),
    ).toBeUndefined();
    queue.start();
    await eventually(() => seen.length === 1);
    await queue.stop();
    expect(seen).toEqual(["a"]);
  });

  test("retries failures, then archives the job", async () => {
    const queue = new JobQueue(services.db.sql, logger);
    let attempts = 0;
    queue.register("test.fail", async () => {
      attempts++;
      throw new Error("nope");
    });
    const id = await queue.enqueue("test.fail", {}, { maxAttempts: 1 });
    queue.start();
    await eventually(
      async () =>
        (await services.db.sql`SELECT 1 FROM failed_job WHERE id = ${id}`)
          .length === 1,
    );
    await queue.stop();
    expect(attempts).toBe(1);

    // The dashboard's retry puts it back
    expect(await queue.retryFailed(id!)).toBeTrue();
    expect(
      (await services.db.sql`SELECT 1 FROM job WHERE queue = 'test.fail'`)
        .length,
    ).toBe(1);
  });

  test("two workers never run the same job", async () => {
    const counts = new Map<string, number>();
    const workers = [
      new JobQueue(services.db.sql, logger),
      new JobQueue(services.db.sql, logger),
    ];
    for (const worker of workers) {
      worker.register<{ n: number }>(
        "test.share",
        async (job) => {
          counts.set(job.id, (counts.get(job.id) ?? 0) + 1);
        },
        { concurrency: 5 },
      );
    }
    for (let n = 0; n < 40; n++) await workers[0]!.enqueue("test.share", { n });
    for (const worker of workers) worker.start();
    await eventually(() => counts.size === 40, 15_000);
    await Promise.all(workers.map((worker) => worker.stop()));
    expect([...counts.values()].every((count) => count === 1)).toBeTrue();
  }, 20_000);

  test("schedules reject expressions that never fire", async () => {
    const queue = new JobQueue(services.db.sql, logger);
    expect(queue.schedule("bad", "0 0 31 2 *", "test.run")).rejects.toThrow();
  });
});
