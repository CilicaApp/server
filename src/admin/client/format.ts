/**
 * How the dashboard writes numbers, sizes and times (design system: Type rules). Tabular figures
 * are a CSS concern; this file only decides the words and digits.
 */

const LOCALE = "en-GB";

/** Full numbers below 100,000, compact above (`128.4K`). */
export function number(value: number): string {
  if (Math.abs(value) < 100_000) return value.toLocaleString(LOCALE);
  return new Intl.NumberFormat(LOCALE, {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(value);
}

/** Bytes as `412 MB`, `2.4 GB`. */
export function bytes(value: number): string {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let size = value;
  let unit = 0;
  while (size >= 1000 && unit < units.length - 1) {
    size /= 1000;
    unit += 1;
  }
  const digits = unit === 0 || size >= 100 ? 0 : 1;
  return `${size.toFixed(digits)} ${units[unit]}`;
}

/** Seconds of audio as hours with one decimal: `16.4 h`. */
export function hours(seconds: number): string {
  return `${(seconds / 3600).toLocaleString(LOCALE, { maximumFractionDigits: 1 })} h`;
}

/** `25 Nov` this year, `25 Nov 2025` otherwise, in UTC. */
export function date(value: string | Date | null | undefined): string {
  if (!value) return "—";
  const at = new Date(value);
  const sameYear = at.getUTCFullYear() === new Date().getUTCFullYear();
  return at.toLocaleDateString(LOCALE, {
    day: "numeric",
    month: "short",
    year: sameYear ? undefined : "numeric",
    timeZone: "UTC",
  });
}

/** `14:02`, in UTC: the audit log's absolute times. */
export function time(value: string | Date): string {
  return new Date(value).toLocaleTimeString(LOCALE, {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  });
}

/** The full UTC timestamp for tooltips and exports: `25 Nov 2026, 13:41:07 UTC`. */
export function timestamp(value: string | Date): string {
  return `${new Date(value).toLocaleString(LOCALE, {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZone: "UTC",
  })} UTC`;
}

/** "Just now", "4 min ago", "3 hours ago", "Yesterday", "12 days ago", then the date. */
export function ago(value: string | Date | null | undefined): string {
  if (!value) return "Never";
  const ms = Date.now() - new Date(value).getTime();
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  const days = Math.round(hours / 24);
  if (days === 1) return "Yesterday";
  if (days < 30) return `${days} days ago`;
  return date(value);
}

/** A short span until a moment: "24 min", "3 h 10 min". */
export function until(value: string | Date): string {
  const minutes = Math.max(
    0,
    Math.ceil((new Date(value).getTime() - Date.now()) / 60_000),
  );
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return rest
    ? `${Math.floor(minutes / 60)} h ${rest} min`
    : `${minutes / 60} h`;
}

/** "1 account", "3 accounts". */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${number(count)} ${count === 1 ? one : many}`;
}

/** Two initials for an avatar, from a name or an email. */
export function initials(nameOrEmail: string): string {
  const base = nameOrEmail.includes("@")
    ? nameOrEmail.split("@")[0]!
    : nameOrEmail;
  const parts = base.split(/[\s._-]+/).filter(Boolean);
  const letters =
    parts.length >= 2 ? parts[0]![0]! + parts[1]![0]! : base.slice(0, 2);
  return letters.toUpperCase();
}
