import { afterAll, expect, test } from "bun:test";
import { periodOf } from "../src/usage/metering.ts";
import { createTestServer } from "./harness.ts";

const { services } = await createTestServer();
afterAll(() => services.close());

test("periods are calendar months in UTC", () => {
  const period = periodOf(new Date("2026-12-31T23:59:59Z"));
  expect(period.key).toBe("2026-12");
  expect(period.start.toISOString()).toBe("2026-12-01T00:00:00.000Z");
  expect(period.end.toISOString()).toBe("2027-01-01T00:00:00.000Z");
  expect(periodOf("2027-02").end.toISOString()).toBe(
    "2027-03-01T00:00:00.000Z",
  );
});

test("housekeeping keeps usage partitions ready for the coming months, and can run again", async () => {
  await services.metering.ensurePartitions(3);
  await services.metering.ensurePartitions(3);
  const rows = (await services.db.primary.execute(
    `SELECT c.relname AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = 'usage_event'::regclass`,
  )) as unknown as Array<{ name: string }>;
  const names = rows.map((row) => row.name);
  const now = new Date();
  for (let offset = 0; offset <= 3; offset++) {
    const key = periodOf(
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset)),
    ).key;
    expect(names).toContain(`usage_event_y${key.replace("-", "m")}`);
  }
  expect(names).toContain("usage_event_default");
});
