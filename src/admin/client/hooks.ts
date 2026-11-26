/**
 * Data hooks shared by the pages: loading from the admin API with stale-while-failing, and
 * per-browser conveniences kept in local storage.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { messageOf } from "./api.ts";

/** What a page knows about one request. */
export interface Loaded<T> {
  data: T | null;
  /** Why the last load failed. With `data` set, the rows shown are from an earlier load. */
  error: string | null;
  loading: boolean;
  /** When the shown data was loaded. */
  loadedAt: Date | null;
  reload(): void;
}

/**
 * Loads data and keeps the last good copy when a refresh fails, so a table can say "Showing data
 * from 14:02" instead of going blank. Reloads when `key` changes.
 */
export function useLoad<T>(
  load: () => Promise<T>,
  key: unknown[] = [],
): Loaded<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadedAt, setLoadedAt] = useState<Date | null>(null);
  const [tick, setTick] = useState(0);
  const latest = useRef(load);
  latest.current = load;

  useEffect(() => {
    let current = true;
    setLoading(true);
    latest
      .current()
      .then((value) => {
        if (!current) return;
        setData(value);
        setError(null);
        setLoadedAt(new Date());
      })
      .catch((caught) => current && setError(messageOf(caught)))
      .finally(() => current && setLoading(false));
    return () => {
      current = false;
    };
  }, [tick, ...key]);

  const reload = useCallback(() => setTick((n) => n + 1), []);
  return { data, error, loading, loadedAt, reload };
}

/** A value remembered in this browser only (density, theme). Never anything that matters. */
export function useRemembered<T extends string>(
  name: string,
  fallback: T,
  allowed: readonly T[],
): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const stored = localStorage.getItem(`cilica-admin.${name}`) as T | null;
      return stored && allowed.includes(stored) ? stored : fallback;
    } catch {
      return fallback;
    }
  });
  const remember = (next: T) => {
    setValue(next);
    try {
      localStorage.setItem(`cilica-admin.${name}`, next);
    } catch {
      // Storage can be off; the choice still applies until the page reloads
    }
  };
  return [value, remember];
}

/** `value`, once it has stopped changing for `ms`. */
export function useDebounced<T>(value: T, ms = 250): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}
