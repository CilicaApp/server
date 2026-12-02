/**
 * Things that sit above the page: dialogs (native `<dialog>`, so focus is trapped and the page
 * behind is inert), menus, toasts, and the cards that open over a table, alone or stacked.
 */
import {
  createContext,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Icon, type IconName } from "./icons.tsx";

// ---------- Presence ---------- //

/**
 * Keeps what it last showed on screen while it plays its way out, so overlays leave the way they
 * came (design system: Motion). While leaving, its wrapper takes the `leaving` class, which the
 * styles use to start each overlay's `-out` animation, and goes inert so the page beside it stays
 * live. It waits for those animations (none, with reduced motion, so it goes at once); new
 * children arriving meanwhile cancel the exit.
 */
export function Presence({
  children,
  onGone,
}: {
  children: ReactNode;
  /** Called once the exit has played. */
  onGone?: () => void;
}) {
  const present =
    children !== null && children !== undefined && children !== false;
  const last = useRef<ReactNode>(children);
  if (present) last.current = children;

  // Leaving starts when the children go and ends when the exit has played
  const [shown, setShown] = useState(present);
  const [was, setWas] = useState(present);
  if (was !== present) {
    setWas(present);
    if (present) setShown(true);
  }
  const leaving = shown && !present;

  const host = useRef<HTMLDivElement>(null);
  const gone = useRef(onGone);
  gone.current = onGone;
  useLayoutEffect(() => {
    if (!leaving) return;
    let live = true;
    const exits = (host.current?.getAnimations({ subtree: true }) ?? []).filter(
      (animation) =>
        animation instanceof CSSAnimation &&
        animation.animationName.endsWith("-out"),
    );
    void Promise.allSettled(exits.map((animation) => animation.finished)).then(
      () => {
        if (!live) return;
        setShown(false);
        gone.current?.();
      },
    );
    return () => {
      live = false;
    };
  }, [leaving]);

  if (!shown) return null;
  return (
    <div
      ref={host}
      className={leaving ? "presence leaving" : "presence"}
      inert={leaving}
    >
      {present ? children : last.current}
    </div>
  );
}

/**
 * The items that are here plus the ones that just left, each in its place, so a list of overlays
 * can give every item its own `Presence`. `forget` drops one once its exit has played.
 */
export function useDeparting<T>(
  items: T[],
  keyOf: (item: T) => string,
): {
  entries: Array<{ key: string; item: T; gone: boolean }>;
  forget(key: string): void;
} {
  const here = new Map(items.map((item) => [keyOf(item), item]));
  const signature = [...here.keys()].join("\n");
  const [seen, setSeen] = useState({ signature, list: [...here] });

  // Ones that left keep their places; new ones join at the end
  let list = seen.list;
  if (seen.signature !== signature) {
    const known = new Set(list.map(([key]) => key));
    list = [...list, ...[...here].filter(([key]) => !known.has(key))];
    setSeen({ signature, list });
  }

  const forget = useCallback(
    (key: string) =>
      setSeen((current) => ({
        ...current,
        list: current.list.filter(([known]) => known !== key),
      })),
    [],
  );
  return {
    entries: list.map(([key, old]) => ({
      key,
      item: here.get(key) ?? old,
      gone: !here.has(key),
    })),
    forget,
  };
}

// ---------- Dialog ---------- //

/**
 * A modal dialog. It traps focus, starts on the element marked `autoFocus` (the first field, or
 * the safe button), and Esc cancels unless `onCancel` says otherwise.
 */
export function Dialog({
  title,
  children,
  onClose,
  wide,
  alert,
  describedBy,
}: {
  title: ReactNode;
  children: ReactNode;
  /** Called on Esc. Return false to keep the dialog open (it then asks first). */
  onClose(): boolean | void;
  wide?: boolean;
  alert?: boolean;
  describedBy?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  // Closes before React removes it, or the browser can't hand focus back to what opened it
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="dialog-host"
      role={alert ? "alertdialog" : "dialog"}
      aria-labelledby={titleId}
      aria-describedby={describedBy}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <div className={`dialog dialog-in ${wide ? "wide" : ""}`.trim()}>
        <h2 id={titleId}>{title}</h2>
        {children}
      </div>
    </dialog>
  );
}

// ---------- Menu ---------- //

/** One menu item. A `lockedFor` item is shown with a lock and the role that can use it. */
export interface MenuItem {
  label: string;
  icon: IconName;
  onSelect(): void;
  danger?: boolean;
  lockedFor?: string;
  /** Tooltip, used for locked items and API equivalents. */
  hint?: string;
  separatorBefore?: boolean;
  /**
   * Confirm in place: the first choice turns the item into this label (same size, the menu stays
   * open) and the second runs it (design system: Two-click confirm).
   */
  confirmLabel?: string;
}

/**
 * A glass menu that opens from its trigger, below it when there's room and above it otherwise, and
 * grows from the trigger's corner. Arrow keys move, a letter jumps to the next item that starts
 * with it, Esc closes and returns focus to the trigger. `head` sits above the items (a title, a
 * detail, a control of its own); arrow keys skip it.
 */
export function Menu({
  label,
  items,
  head,
  trigger,
  align = "end",
}: {
  label: string;
  items: MenuItem[];
  head?: ReactNode;
  trigger?: (props: {
    open: boolean;
    toggle(): void;
    ref: React.RefObject<HTMLButtonElement | null>;
    menuId: string;
  }) => ReactNode;
  align?: "start" | "end";
}) {
  const [open, setOpen] = useState(false);
  const [armed, setArmed] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();

  // Place the menu by its trigger, fixed to the viewport so scrolling panels can't clip it, and
  // keep it there while the page scrolls
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const element = menu.current;
      const anchor = button.current;
      if (!element || !anchor) return;
      const trigger = anchor.getBoundingClientRect();
      const box = element.getBoundingClientRect();
      const below = trigger.bottom + 4 + box.height <= window.innerHeight;
      const left = align === "end" ? trigger.right - box.width : trigger.left;
      element.style.left = `${Math.max(8, Math.min(left, window.innerWidth - box.width - 8))}px`;
      element.style.top = `${below ? trigger.bottom + 4 : Math.max(8, trigger.top - 4 - box.height)}px`;
      element.style.transformOrigin = `${below ? "top" : "bottom"} ${align === "end" ? "right" : "left"}`;
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open, align]);

  // Close on a click elsewhere
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      if (
        !menu.current?.contains(event.target as Node) &&
        !button.current?.contains(event.target as Node)
      )
        setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    menu.current
      ?.querySelector<HTMLElement>('[role="menuitem"]')
      ?.focus({ preventScroll: true });
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  // An armed item settles back if it isn't chosen again soon, and when the menu closes
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(null), 4000);
    return () => clearTimeout(timer);
  }, [armed]);
  useEffect(() => {
    if (!open) setArmed(null);
  }, [open]);

  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  /** Chooses an item: runs it, or arms it first when it confirms in place. */
  const choose = (item: MenuItem) => {
    if (item.lockedFor) return;
    if (item.confirmLabel && armed !== item.label) {
      setArmed(item.label);
      return;
    }
    setOpen(false);
    item.onSelect();
  };
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    const entries = [
      ...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ??
        []),
    ];
    const index = entries.indexOf(document.activeElement as HTMLElement);
    if (event.key === "Escape") {
      // Only the menu closes, not a card it sits in
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : entries.length - 1;
      entries[(index + step) % entries.length]?.focus();
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      entries[event.key === "Home" ? 0 : entries.length - 1]?.focus();
    } else if (event.key === "Tab") {
      setOpen(false);
    } else if (/^[a-z]$/i.test(event.key)) {
      const after = [
        ...entries.slice(index + 1),
        ...entries.slice(0, index + 1),
      ];
      after
        .find((entry) =>
          entry.textContent?.toLowerCase().startsWith(event.key.toLowerCase()),
        )
        ?.focus();
    }
  };

  return (
    <span className="menu-anchor">
      {trigger ? (
        trigger({ open, toggle: () => setOpen(!open), ref: button, menuId })
      ) : (
        <button
          ref={button}
          type="button"
          className="iconbtn"
          aria-label={label}
          title={label}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          onClick={(event) => {
            event.stopPropagation();
            setOpen(!open);
          }}
        >
          <Icon name="more" />
        </button>
      )}
      <Presence>
        {open && (
          <div
            ref={menu}
            id={menuId}
            className="menu menu-pop"
            role="menu"
            aria-label={label}
            onKeyDown={keys}
          >
            {head && (
              <>
                <div className="menu-head">{head}</div>
                <div className="menu-sep" role="separator" />
              </>
            )}
            {items.map((item) => (
              <div key={item.label}>
                {item.separatorBefore && (
                  <div className="menu-sep" role="separator" />
                )}
                <div
                  role="menuitem"
                  tabIndex={-1}
                  className={[
                    "menu-item",
                    item.danger ? "danger" : "",
                    item.confirmLabel ? "arm" : "",
                    armed === item.label ? "armed" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  aria-disabled={item.lockedFor ? true : undefined}
                  title={item.hint}
                  onClick={(event) => {
                    event.stopPropagation();
                    choose(item);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      choose(item);
                    }
                  }}
                >
                  <Icon name={item.icon} />
                  {item.confirmLabel ? (
                    <span className="arm-l">
                      <span className="arm-a">{item.label}</span>
                      <span className="arm-b">{item.confirmLabel}</span>
                    </span>
                  ) : (
                    item.label
                  )}
                  {item.lockedFor && (
                    <span className="lock">
                      <Icon name="lock" className="ico-xs" />
                      {item.lockedFor}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </Presence>
    </span>
  );
}

// ---------- Toasts ---------- //

/** One toast: what happened, in the past tense, with Undo when it can be undone. */
export interface ToastInput {
  title: string;
  detail?: string;
  tone?: "success" | "danger" | "info";
  action?: { label: string; run(): void };
}

interface ToastEntry extends ToastInput {
  id: number;
}

const ToastContext = createContext<(toast: ToastInput) => void>(
  () => undefined,
);

/** Shows a toast. */
export function useToast(): (toast: ToastInput) => void {
  return useContext(ToastContext);
}

/**
 * Toasts, bottom right, at most three. Errors stay until dismissed; others leave after 5 s, paused
 * while the pointer or focus is on them.
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastEntry[]>([]);
  const next = useRef(1);
  const push = useCallback((toast: ToastInput) => {
    const id = next.current++;
    setToasts((current) => [...current, { ...toast, id }].slice(-3));
  }, []);
  const dismiss = (id: number) =>
    setToasts((current) => current.filter((toast) => toast.id !== id));
  const { entries, forget } = useDeparting(toasts, (toast) => `${toast.id}`);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="toasts" aria-live="polite">
        {entries.map(({ key, item, gone }) => (
          <Presence key={key} onGone={() => forget(key)}>
            {!gone && <Toast toast={item} onDismiss={() => dismiss(item.id)} />}
          </Presence>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

/** One toast with its own timer. */
function Toast({ toast, onDismiss }: { toast: ToastEntry; onDismiss(): void }) {
  const [paused, setPaused] = useState(false);
  const error = toast.tone === "danger";
  useEffect(() => {
    if (error || paused) return;
    const timer = setTimeout(onDismiss, 5000);
    return () => clearTimeout(timer);
  }, [error, paused, onDismiss]);
  const icons: Record<string, IconName> = {
    success: "ok",
    danger: "alert",
    info: "info",
  };
  const tone = toast.tone ?? "success";
  return (
    <div
      className="toast toast-enter"
      role={error ? "alert" : "status"}
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <Icon
        name={icons[tone]!}
        className={
          tone === "success" ? "ok" : tone === "danger" ? "bad" : "neu"
        }
      />
      <div className="body">
        <div className="t">{toast.title}</div>
        {toast.detail && <div className="d">{toast.detail}</div>}
      </div>
      {toast.action && (
        <button
          type="button"
          className="btn btn-quiet btn-sm"
          onClick={() => {
            toast.action!.run();
            onDismiss();
          }}
        >
          {toast.action.label}
        </button>
      )}
      <button
        type="button"
        className="iconbtn"
        aria-label="Dismiss"
        title="Dismiss"
        onClick={onDismiss}
      >
        <Icon name="x" />
      </button>
    </div>
  );
}

// ---------- Cards and card stacks ---------- //

/** Where a card sits in a stack: how far behind the front it is, and how to get back. */
interface StackPlace {
  depth: number;
  /** The titles of the cards under this one, oldest first. */
  trail: string[];
  /** Brings this card back to the front, closing the ones above it. */
  raise(): void;
  /** Goes back to the card under this one. */
  back?: () => void;
}

const StackContext = createContext<StackPlace | null>(null);

/** One card in a stack: a key, the title its trail shows, and the card itself. */
export interface StackCard {
  key: string;
  title: string;
  node: ReactNode;
}

/**
 * A stack of cards for drilling into nested things (design system: Card stack): an organisation,
 * then one of its members. Opening a linked record puts its card on top; the cards under it step
 * back and stay visible, and clicking one, or Back, returns to it. Three deep at most. A card
 * taken off the top slides out while the one under it comes forward.
 */
export function CardStack({
  cards,
  onKeep,
}: {
  cards: StackCard[];
  /** Keeps the cards up to `count`, closing the ones above. */
  onKeep(count: number): void;
}) {
  const { entries, forget } = useDeparting(cards, (card) => card.key);
  const shown = entries.slice(-3);
  const offset = entries.length - shown.length;
  return (
    <>
      {shown.map(({ key, item: card, gone }, index) => {
        // Where the card sits among the ones still here
        const position = cards.findIndex((here) => here.key === key);
        const below = entries
          .slice(0, offset + index)
          .filter((entry) => !entry.gone)
          .map((entry) => entry.item.title);
        return (
          <StackContext.Provider
            key={key}
            value={{
              depth: gone ? 0 : cards.length - 1 - position,
              trail: below,
              raise: () => onKeep(position + 1),
              back: below.length ? () => onKeep(position) : undefined,
            }}
          >
            <Presence onGone={() => forget(key)}>{!gone && card.node}</Presence>
          </StackContext.Provider>
        );
      })}
    </>
  );
}

/**
 * The single way to inspect one object: a card that floats over the right of the page, springing
 * in from the edge. The table beside it stays live; on narrow screens it covers the table with a
 * scrim that closes it. Esc closes it and the caller returns focus to the row. Inside a
 * `CardStack`, cards under the front one step back, and the front one shows the trail back. Put
 * it in a `Presence` so it slides out when it closes.
 */
export function Drawer({
  label,
  type,
  onClose,
  onPrevious,
  onNext,
  head,
  children,
}: {
  label: string;
  type: string;
  onClose(): void;
  onPrevious?: () => void;
  onNext?: () => void;
  /** Identity, badges, the main actions and tabs. */
  head: ReactNode;
  /** The selected section. */
  children: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  const place = useContext(StackContext);
  const behind = !!place && place.depth > 0;
  useEffect(() => {
    if (!behind) ref.current?.focus();
  }, [behind]);
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    const typing = (event.target as HTMLElement).closest(
      "input, textarea, select",
    );
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
    } else if (!typing && event.key === "[" && onPrevious) onPrevious();
    else if (!typing && event.key === "]" && onNext) onNext();
  };

  // A card under the front one steps back, goes inert, and a click brings it forward. It keeps
  // its contents, so it slides forward again rather than springing in anew.
  const trail = place?.trail ?? [];
  return (
    <>
      {trail.length === 0 && (
        <div className="drawer-scrim" aria-hidden="true" onClick={onClose} />
      )}
      <aside
        className={behind ? "drawer behind" : "drawer"}
        aria-label={behind ? `${label}, behind` : label}
        ref={ref}
        tabIndex={-1}
        style={
          behind ? ({ "--depth": place.depth } as CSSProperties) : undefined
        }
        onClick={behind ? place.raise : undefined}
        onKeyDown={keys}
        inert={behind}
      >
        <div className="drawer-head">
          <div className="drawer-top">
            {place?.back ? (
              <nav className="drawer-trail" aria-label="Back to">
                <button
                  type="button"
                  className="iconbtn"
                  aria-label={`Back to ${trail[trail.length - 1]}`}
                  title={`Back to ${trail[trail.length - 1]}`}
                  onClick={place.back}
                >
                  <Icon name="chev-l" />
                </button>
                <span>{trail.join(" › ")}</span>
              </nav>
            ) : (
              <span>{type}</span>
            )}
            <span className="end">
              {onPrevious && (
                <button
                  type="button"
                  className="iconbtn"
                  aria-label={`Previous ${type.toLowerCase()}`}
                  title={`Previous ${type.toLowerCase()} ([)`}
                  onClick={onPrevious}
                >
                  <Icon name="arrow-up" />
                </button>
              )}
              {onNext && (
                <button
                  type="button"
                  className="iconbtn"
                  aria-label={`Next ${type.toLowerCase()}`}
                  title={`Next ${type.toLowerCase()} (])`}
                  onClick={onNext}
                >
                  <Icon name="arrow-down" />
                </button>
              )}
              <button
                type="button"
                className="iconbtn"
                aria-label="Close"
                title="Close (Esc)"
                onClick={onClose}
              >
                <Icon name="x" />
              </button>
            </span>
          </div>
          {head}
        </div>
        <div className="drawer-body">{children}</div>
      </aside>
    </>
  );
}
