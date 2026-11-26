import type { RemoteSchedule } from "../db/schema/index.ts";

/** Runs due at the same moment are spread over this window, so a fleet doesn't start at once. */
export const JITTER_MS = 5 * 60_000;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** A wall-clock date and time in one time zone. */
interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0 = Monday … 6 = Sunday, as the app numbers them. */
  weekday: number;
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/**
 * When a remote task runs, worked out the way the app does it (`crates/scheduler/src/schedule.rs`)
 * from the schedule and time zone its owner handed over: wall-clock times that stay put across
 * daylight saving changes, a time skipped by a change moved to the first minute after it, and a
 * time that happens twice taken the first time.
 */
export class RemoteScheduler {
  private readonly formats = new Map<string, Intl.DateTimeFormat>();

  /** Whether `timeZone` is an IANA zone this server knows. */
  static isTimeZone(timeZone: string): boolean {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The first run strictly after `after`. `lastScheduled` anchors every-N-days schedules, as the
   * last run does in the app. No jitter.
   */
  next(
    schedule: RemoteSchedule,
    timeZone: string,
    after: Date,
    lastScheduled?: Date | null,
  ): Date {
    // Wall-clock times on the days ahead, the first one after `after`
    const today = this.wall(after.getTime(), timeZone);
    const at = (offsetDays: number) =>
      this.dayAt(today, offsetDays, schedule.hour, schedule.minute, timeZone);
    const firstAfter = (days: number[], fallbackMs: number) =>
      days.map(at).find((time) => time > after.getTime()) ??
      after.getTime() + fallbackMs;

    switch (schedule.type) {
      case "daily":
        return new Date(firstAfter([0, 1, 2], DAY_MS));
      case "weekly": {
        const wanted = Math.min(Math.max(schedule.weekday, 0), 6);
        const days = [...Array(9).keys()].filter(
          (offset) => (today.weekday + offset) % 7 === wanted,
        );
        return new Date(firstAfter(days, 7 * DAY_MS));
      }
      case "every_n_days": {
        // From the last run's day, or the next time of day when there was none or it's long gone
        const days = Math.max(schedule.days, 1);
        if (lastScheduled) {
          const last = this.wall(lastScheduled.getTime(), timeZone);
          const base = this.dayAt(
            last,
            days,
            schedule.hour,
            schedule.minute,
            timeZone,
          );
          if (base > after.getTime()) return new Date(base);
        }
        return new Date(firstAfter([0, 1, 2], DAY_MS));
      }
    }
  }

  /** `when` moved later by a random amount within the jitter window. */
  jitter(when: Date, random: () => number = Math.random): Date {
    return new Date(when.getTime() + Math.floor(random() * JITTER_MS));
  }

  // ---------- Time zones ---------- //

  /** The wall-clock date and time at `ms` in `timeZone`. */
  private wall(ms: number, timeZone: string): WallTime {
    const parts = Object.fromEntries(
      this.format(timeZone)
        .formatToParts(new Date(ms))
        .map((part) => [part.type, part.value]),
    );
    return {
      year: Number(parts.year),
      month: Number(parts.month),
      day: Number(parts.day),
      hour: Number(parts.hour),
      minute: Number(parts.minute),
      weekday: WEEKDAYS.indexOf(parts.weekday ?? "Mon"),
    };
  }

  /** The instant `offsetDays` after `date`'s day at `hour:minute` local time in `timeZone`. */
  private dayAt(
    date: WallTime,
    offsetDays: number,
    hour: number,
    minute: number,
    timeZone: string,
  ): number {
    const day = new Date(
      Date.UTC(date.year, date.month - 1, date.day + offsetDays),
    );
    return this.localToUtc(
      {
        year: day.getUTCFullYear(),
        month: day.getUTCMonth() + 1,
        day: day.getUTCDate(),
      },
      Math.min(Math.max(hour, 0), 23),
      Math.min(Math.max(minute, 0), 59),
      timeZone,
    );
  }

  /**
   * The instant a local date and time happens in `timeZone`: the earliest when it happens twice,
   * the first valid minute after it when it doesn't happen at all.
   */
  private localToUtc(
    date: { year: number; month: number; day: number },
    hour: number,
    minute: number,
    timeZone: string,
  ): number {
    for (let step = 0; step <= 180; step++) {
      // The wall time as if it were UTC, then each nearby offset tried against it
      const naive = Date.UTC(
        date.year,
        date.month - 1,
        date.day,
        hour,
        minute + step,
      );
      const wanted = this.wall(naive, "UTC");
      const candidates = [-DAY_MS, 0, DAY_MS]
        .map((shift) => naive - this.offset(naive + shift, timeZone))
        .filter((instant) => {
          const wall = this.wall(instant, timeZone);
          return (
            wall.year === wanted.year &&
            wall.month === wanted.month &&
            wall.day === wanted.day &&
            wall.hour === wanted.hour &&
            wall.minute === wanted.minute
          );
        });
      if (candidates.length > 0) return Math.min(...candidates);
    }
    return Date.UTC(date.year, date.month - 1, date.day, hour, minute);
  }

  /** How far `timeZone` is ahead of UTC at `ms`. */
  private offset(ms: number, timeZone: string): number {
    const wall = this.wall(ms, timeZone);
    const asUtc = Date.UTC(
      wall.year,
      wall.month - 1,
      wall.day,
      wall.hour,
      wall.minute,
    );
    return asUtc - Math.floor(ms / MINUTE_MS) * MINUTE_MS;
  }

  /** A cached formatter for `timeZone`. */
  private format(timeZone: string): Intl.DateTimeFormat {
    let format = this.formats.get(timeZone);
    if (!format) {
      format = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        weekday: "short",
      });
      this.formats.set(timeZone, format);
    }
    return format;
  }
}
