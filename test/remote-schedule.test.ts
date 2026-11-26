import { describe, expect, test } from "bun:test";
import { JITTER_MS, RemoteScheduler } from "../src/tasks/schedule.ts";

const scheduler = new RemoteScheduler();
const utc = (iso: string) => new Date(iso);

describe("remote task schedules", () => {
  test("daily runs today or tomorrow, strictly after", () => {
    const daily = { type: "daily", hour: 9, minute: 0 } as const;
    expect(
      scheduler
        .next(daily, "Europe/London", utc("2026-06-10T07:00:00Z"))
        .toISOString(),
    ).toBe("2026-06-10T08:00:00.000Z");
    expect(
      scheduler
        .next(daily, "Europe/London", utc("2026-06-10T08:00:00Z"))
        .toISOString(),
    ).toBe("2026-06-11T08:00:00.000Z");
  });

  test("weekly finds the weekday", () => {
    // 2026-06-10 is a Wednesday; Friday is 4
    const friday = {
      type: "weekly",
      weekday: 4,
      hour: 16,
      minute: 30,
    } as const;
    expect(
      scheduler.next(friday, "UTC", utc("2026-06-10T12:00:00Z")).toISOString(),
    ).toBe("2026-06-12T16:30:00.000Z");
    const wednesday = {
      type: "weekly",
      weekday: 2,
      hour: 9,
      minute: 0,
    } as const;
    expect(
      scheduler
        .next(wednesday, "UTC", utc("2026-06-10T12:00:00Z"))
        .toISOString(),
    ).toBe("2026-06-17T09:00:00.000Z");
  });

  test("every few days counts from the last run, without a backlog", () => {
    const every3 = {
      type: "every_n_days",
      days: 3,
      hour: 9,
      minute: 0,
    } as const;
    const last = utc("2026-06-10T09:00:05Z");
    expect(scheduler.next(every3, "UTC", last, last).toISOString()).toBe(
      "2026-06-13T09:00:00.000Z",
    );
    expect(
      scheduler
        .next(every3, "UTC", utc("2026-06-20T10:00:00Z"), last)
        .toISOString(),
    ).toBe("2026-06-21T09:00:00.000Z");
    expect(
      scheduler.next(every3, "UTC", utc("2026-06-10T08:00:00Z")).toISOString(),
    ).toBe("2026-06-10T09:00:00.000Z");
  });

  test("daylight saving: a skipped time moves on, a repeated one is taken first", () => {
    const early = { type: "daily", hour: 1, minute: 30 } as const;
    // London skips 01:00–02:00 on 2026-03-29
    const next = scheduler.next(
      early,
      "Europe/London",
      utc("2026-03-28T23:00:00Z"),
    );
    expect(next.toISOString()).toBe("2026-03-29T01:00:00.000Z");
    expect(scheduler.next(early, "Europe/London", next).toISOString()).toBe(
      "2026-03-30T00:30:00.000Z",
    );
    // London repeats 01:00–02:00 on 2026-10-25
    expect(
      scheduler
        .next(early, "Europe/London", utc("2026-10-24T23:00:00Z"))
        .toISOString(),
    ).toBe("2026-10-25T00:30:00.000Z");
    // Wall-clock time holds across the change for every few days
    const every3 = {
      type: "every_n_days",
      days: 3,
      hour: 9,
      minute: 0,
    } as const;
    const last = utc("2026-03-06T14:00:00Z");
    expect(
      scheduler.next(every3, "America/New_York", last, last).toISOString(),
    ).toBe("2026-03-09T13:00:00.000Z");
  });

  test("tasks due at the same time are spread over the jitter window", () => {
    const at = utc("2026-06-10T09:00:00Z");
    const spread = [...Array(500)].map(
      () => scheduler.jitter(at).getTime() - at.getTime(),
    );
    expect(Math.min(...spread)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...spread)).toBeLessThan(JITTER_MS);
    expect(
      new Set(spread.map((ms) => Math.floor(ms / 1000))).size,
    ).toBeGreaterThan(100);
  });

  test("time zones are checked", () => {
    expect(RemoteScheduler.isTimeZone("Europe/Ljubljana")).toBe(true);
    expect(RemoteScheduler.isTimeZone("Mars/Olympus")).toBe(false);
  });
});
