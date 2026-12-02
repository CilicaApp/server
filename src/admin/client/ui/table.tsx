/**
 * The data table (design system: Data table). A real `<table>` with a roving tab stop: one Tab
 * enters it, ↑/↓ (or j/k) move between rows, Home/End jump, Space checks a row, Shift+↑/↓ extends
 * the check, Enter opens the card. Columns carry a priority; priority 2 and 3 step back as the
 * panel narrows. Resting the pointer on a row shows its `peek`; rows in `pending` shimmer while
 * the server confirms an action on them. The toolbar, selection tray and footer are the page's.
 */
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { Check, useDelayed } from "./controls.tsx";
import { Icon } from "./icons.tsx";
import { Presence } from "./overlays.tsx";

/** One column. Priority 1 always shows; 2 and 3 drop first on narrow panels. */
export interface Column<Row> {
  key: string;
  header: string;
  priority?: 1 | 2 | 3;
  numeric?: boolean;
  /** Marks the column the server sorts by (newest first), so it's announced. */
  sorted?: "descending" | "ascending";
  /** Secondary text in `ink-3`. */
  secondary?: boolean;
  render(row: Row): ReactNode;
}

/** Table density, remembered per browser. */
export type Density = "regular" | "compact";

/** A data table with keyboard navigation, optional row checks and the loading and empty states. */
export function DataTable<Row>({
  label,
  columns,
  rows,
  rowKey,
  openKey,
  onOpen,
  selected,
  onSelect,
  actions,
  loading,
  empty,
  total,
  density = "regular",
  rowLabel,
  peek,
  pending,
}: {
  label: string;
  columns: Column<Row>[];
  rows: Row[];
  rowKey(row: Row): string;
  /** The row whose drawer is open. */
  openKey?: string | null;
  onOpen?: (row: Row) => void;
  /** Checked rows, when the table offers bulk actions. */
  selected?: ReadonlySet<string>;
  onSelect?: (keys: Set<string>) => void;
  /** The `⋯` menu for a row. */
  actions?: (row: Row) => ReactNode;
  loading?: boolean;
  /** Shown instead of rows when there are none. */
  empty?: ReactNode;
  /** Every matching row, for `aria-rowcount`, when the server can count it. */
  total?: number;
  density?: Density;
  /** Names a row for its checkbox and actions ("robin.k@example.com"). */
  rowLabel(row: Row): string;
  /** A short preview of a row, shown when the pointer rests on it (design system: Peek). */
  peek?: (row: Row) => ReactNode;
  /** Rows an action is running on; they shimmer until it settles. */
  pending?: ReadonlySet<string>;
}) {
  const body = useRef<HTMLTableSectionElement>(null);
  const [focusIndex, setFocusIndex] = useState(0);
  const [anchor, setAnchor] = useState<number | null>(null);
  const showSkeleton = useDelayed(!!loading && rows.length === 0);
  const selectable = selected !== undefined && onSelect !== undefined;
  const peeking = usePeek(!!peek);

  // Keep the roving tab stop on a row that exists
  useEffect(() => {
    if (focusIndex >= rows.length) setFocusIndex(Math.max(0, rows.length - 1));
  }, [rows.length, focusIndex]);

  const focusRow = (index: number) => {
    setFocusIndex(index);
    body.current?.querySelectorAll<HTMLTableRowElement>("tr")[index]?.focus();
  };

  const toggle = (key: string, on: boolean) => {
    if (!onSelect || !selected) return;
    const next = new Set(selected);
    if (on) next.add(key);
    else next.delete(key);
    onSelect(next);
  };

  const keys = (
    event: KeyboardEvent<HTMLTableRowElement>,
    index: number,
    row: Row,
  ) => {
    // Keys typed on a row's own buttons are theirs
    if (event.target !== event.currentTarget) return;
    const last = rows.length - 1;
    let next: number | null = null;
    if (event.key === "ArrowDown" || event.key === "j")
      next = Math.min(index + 1, last);
    if (event.key === "ArrowUp" || event.key === "k")
      next = Math.max(index - 1, 0);
    if (event.key === "Home") next = 0;
    if (event.key === "End") next = last;
    if (next !== null) {
      event.preventDefault();
      // Shift extends the check from where it started
      if (
        event.shiftKey &&
        selectable &&
        (event.key === "ArrowDown" || event.key === "ArrowUp")
      ) {
        const start = anchor ?? index;
        setAnchor(start);
        const [from, to] = start < next ? [start, next] : [next, start];
        const keys = new Set(selected);
        for (let i = from; i <= to; i++) keys.add(rowKey(rows[i]!));
        onSelect!(keys);
      } else setAnchor(null);
      focusRow(next);
    } else if (event.key === " " && selectable) {
      event.preventDefault();
      const key = rowKey(row);
      toggle(key, !selected!.has(key));
      setAnchor(index);
    } else if (event.key === "Enter" && onOpen) {
      event.preventDefault();
      onOpen(row);
    }
  };

  const pageKeys = rows.map(rowKey);
  const checkedOnPage = selectable
    ? pageKeys.filter((key) => selected!.has(key)).length
    : 0;
  const headerChecked: boolean | "mixed" =
    checkedOnPage === 0
      ? false
      : checkedOnPage === pageKeys.length
        ? true
        : "mixed";
  const priority = (column: Column<Row>) =>
    column.priority ? `p${column.priority}` : "";

  return (
    <div className="tbl-scroll">
      <table
        className={`tbl ${density === "compact" ? "compact" : ""}`.trim()}
        aria-label={label}
        aria-rowcount={total !== undefined ? total + 1 : undefined}
        aria-busy={loading || undefined}
      >
        <thead>
          <tr aria-rowindex={total !== undefined ? 1 : undefined}>
            {selectable && (
              <th className="cb">
                <Check
                  checked={headerChecked}
                  label="Select all on this page"
                  onChange={(on) => {
                    const next = new Set(selected);
                    for (const key of pageKeys) {
                      if (on) next.add(key);
                      else next.delete(key);
                    }
                    onSelect!(next);
                  }}
                />
              </th>
            )}
            {columns.map((column) => (
              <th
                key={column.key}
                scope="col"
                className={
                  `${priority(column)} ${column.numeric ? "num" : ""}`.trim() ||
                  undefined
                }
                aria-sort={column.sorted}
              >
                {column.sorted ? (
                  <span className="th-sorted">
                    {column.header}
                    <Icon
                      name={
                        column.sorted === "descending"
                          ? "arrow-down"
                          : "arrow-up"
                      }
                    />
                  </span>
                ) : (
                  column.header
                )}
              </th>
            ))}
            {actions && (
              <th className="act">
                <span className="sr">Actions</span>
              </th>
            )}
          </tr>
        </thead>
        <tbody ref={body}>
          {rows.map((row, index) => {
            const key = rowKey(row);
            const checked = selectable && selected!.has(key);
            return (
              <tr
                key={key}
                tabIndex={index === focusIndex ? 0 : -1}
                aria-rowindex={total !== undefined ? index + 2 : undefined}
                aria-selected={selectable ? checked : undefined}
                data-open={key === openKey ? "true" : undefined}
                data-pending={pending?.has(key) ? "true" : undefined}
                onPointerEnter={(event) =>
                  peeking.rest(key, event.currentTarget)
                }
                onPointerLeave={peeking.leave}
                onFocus={(event) => {
                  if (event.target === event.currentTarget)
                    setFocusIndex(index);
                }}
                onKeyDown={(event) => keys(event, index, row)}
                onClick={(event) => {
                  if (
                    (event.target as HTMLElement).closest(
                      "button, a, input, [role=menu]",
                    )
                  )
                    return;
                  setFocusIndex(index);
                  onOpen?.(row);
                }}
              >
                {selectable && (
                  <td className="cb">
                    <Check
                      checked={checked}
                      label={`Select ${rowLabel(row)}`}
                      tabIndex={-1}
                      onChange={(on) => toggle(key, on)}
                    />
                  </td>
                )}
                {columns.map((column) => (
                  <td
                    key={column.key}
                    className={
                      [
                        priority(column),
                        column.numeric ? "num" : "",
                        column.secondary ? "sec" : "",
                      ]
                        .filter(Boolean)
                        .join(" ") || undefined
                    }
                  >
                    {column.render(row)}
                  </td>
                ))}
                {actions && <td className="act">{actions(row)}</td>}
              </tr>
            );
          })}
          {showSkeleton &&
            Array.from({ length: 6 }, (_, index) => (
              <tr
                key={`skeleton-${index}`}
                aria-hidden="true"
                className="sk-row"
              >
                {selectable && <td className="cb" />}
                {columns.map((column) => (
                  <td
                    key={column.key}
                    className={priority(column) || undefined}
                  >
                    <span className={`sk ${index % 2 ? "w-m" : "w-l"}`} />
                  </td>
                ))}
                {actions && <td className="act" />}
              </tr>
            ))}
        </tbody>
      </table>
      {!loading && rows.length === 0 && empty}
      <Presence>
        {peek &&
          peeking.at &&
          peeking.at.key !== openKey &&
          (() => {
            const row = rows.find(
              (candidate) => rowKey(candidate) === peeking.at!.key,
            );
            return row ? (
              <div
                className="peek"
                aria-hidden="true"
                style={{ top: peeking.at.top, left: peeking.at.left }}
              >
                {peek(row)}
                <span className="peek-foot">
                  Click the row to open its card
                </span>
              </div>
            ) : null;
          })()}
      </Presence>
    </div>
  );
}

/** Waits for the pointer to rest on a row before placing its peek beside the row's first cells. */
function usePeek(enabled: boolean) {
  const [at, setAt] = useState<{
    key: string;
    top: number;
    left: number;
  } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const leave = useCallback(() => {
    clearTimeout(timer.current);
    setAt(null);
  }, []);
  const rest = useCallback(
    (key: string, row: HTMLElement) => {
      if (!enabled || matchMedia("(hover: none)").matches) return;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        const box = row.getBoundingClientRect();
        const top = Math.min(box.top - 8, window.innerHeight - 260);
        setAt({ key, top: Math.max(8, top), left: box.left + 260 });
      }, 450);
    },
    [enabled],
  );
  // The peek belongs to where the row was; scrolling moves on from it
  useEffect(() => {
    if (!at) return;
    window.addEventListener("scroll", leave, true);
    return () => window.removeEventListener("scroll", leave, true);
  }, [at, leave]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return { at, rest, leave };
}

/** The footer: a count and Previous / Next by cursor, never page numbers. */
export function TableFooter({
  summary,
  onPrevious,
  onNext,
}: {
  summary: ReactNode;
  onPrevious?: () => void;
  onNext?: () => void;
}) {
  return (
    <div className="tbl-foot">
      <span>{summary}</span>
      {(onPrevious || onNext) && (
        <span className="end">
          <button
            type="button"
            className="btn btn-quiet btn-sm"
            disabled={!onPrevious}
            onClick={onPrevious}
          >
            <Icon name="chev-l" />
            Previous
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={!onNext}
            onClick={onNext}
          >
            Next
            <Icon name="chev-r" />
          </button>
        </span>
      )}
    </div>
  );
}
