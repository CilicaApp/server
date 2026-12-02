/**
 * Keyboard shortcuts (design system: Keyboard). A button that names a key shows it as a keycap and
 * runs when the key is pressed anywhere on the page, unless someone is typing, a modifier is held,
 * or a dialog other than the button's own is open.
 */
import { useEffect, useRef } from "react";

/** Whether a key press belongs to a field or a modified shortcut rather than to the page. */
function ignored(event: KeyboardEvent): boolean {
  if (event.metaKey || event.ctrlKey || event.altKey) return true;
  const target = event.target as HTMLElement | null;
  return !!target?.closest("input, textarea, select, [contenteditable]");
}

/** Whether `scope` can take keys now: it isn't covered by a dialog it doesn't belong to. */
function reachable(scope: Element | null): boolean {
  const dialog = document.querySelector("dialog[open]");
  return !dialog || (!!scope && dialog.contains(scope));
}

/**
 * Runs `run` when `key` is pressed, while the calling component is mounted. `scope` is an element
 * inside the component, used to tell whether an open dialog covers it.
 */
export function useShortcut(
  key: string | undefined,
  run: () => void,
  scope?: { current: Element | null },
): void {
  const latest = useRef(run);
  latest.current = run;
  useEffect(() => {
    if (!key) return;
    const wanted = key.toLowerCase();
    const press = (event: KeyboardEvent) => {
      if (event.repeat || ignored(event)) return;
      if (event.key.toLowerCase() !== wanted) return;
      if (!reachable(scope?.current ?? null)) return;
      event.preventDefault();
      latest.current();
    };
    document.addEventListener("keydown", press);
    return () => document.removeEventListener("keydown", press);
  }, [key, scope]);
}

/** A keycap, as shown on buttons and in the shortcut sheet. */
export function Keycap({ children }: { children: string }) {
  return (
    <kbd className="kbd" aria-hidden="true">
      {children}
    </kbd>
  );
}
