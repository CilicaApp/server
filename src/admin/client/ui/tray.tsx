/**
 * The selection tray (design system: Selection tray). Checked rows collect in a tray that floats
 * at the foot of the sheet, with a face for each of the first few and a plain count, so the person
 * always sees who they're about to act on, even after scrolling. Esc clears the selection.
 */
import type { ReactNode } from "react";
import { initials } from "../format.ts";
import { Icon } from "./icons.tsx";
import { Presence } from "./overlays.tsx";
import { Keycap, useShortcut } from "./shortcuts.tsx";

/** How many faces the tray shows before it says "+n". */
const FACES = 4;

/** The tray for a table's checked rows. Sinks away once none are checked. */
export function SelectionTray({
  names,
  noun,
  square,
  onClear,
  children,
}: {
  /** The checked rows' names or emails, in order; the first few become faces. */
  names: string[];
  /** What a row is, singular and plural ("account", "accounts"). */
  noun: [string, string];
  /** Rounded squares instead of circles, for things that aren't people. */
  square?: boolean;
  onClear(): void;
  /** The bulk actions that apply to every checked row. */
  children: ReactNode;
}) {
  useShortcut(names.length ? "Escape" : undefined, onClear);
  const extra = names.length - FACES;
  return (
    <Presence>
      {names.length > 0 && (
        <div
          className="tray"
          role="region"
          aria-label="Selected rows"
          aria-live="polite"
        >
          <span className="tray-faces" aria-hidden="true">
            {names.slice(0, FACES).map((name, index) => (
              <span
                key={`${name}-${index}`}
                className={`avatar ${square ? "sq" : ""}`.trim()}
                title={name}
              >
                {initials(name)}
              </span>
            ))}
            {extra > 0 && <span className="avatar more">+{extra}</span>}
          </span>
          <b>
            {names.length} {names.length === 1 ? noun[0] : noun[1]}
          </b>
          <span className="tray-acts">{children}</span>
          <button
            type="button"
            className="btn btn-sm tray-clear"
            aria-label="Clear the selection"
            title="Clear the selection"
            onClick={onClear}
          >
            <Icon name="x" />
            <Keycap>Esc</Keycap>
          </button>
        </div>
      )}
    </Presence>
  );
}
