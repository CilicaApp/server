/**
 * Things that sit above the page: dialogs (native `<dialog>`, so focus is trapped and the page
 * behind is inert), menus, toasts and the detail drawer.
 */
import {
  createContext,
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
  useEffect(() => {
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
}

/**
 * A glass menu that opens from its trigger. Arrow keys move, a letter jumps to the next item that
 * starts with it, Esc closes and returns focus to the trigger.
 */
export function Menu({
  label,
  items,
  trigger,
  align = "end",
}: {
  label: string;
  items: MenuItem[];
  trigger?: (props: {
    open: boolean;
    toggle(): void;
    ref: React.RefObject<HTMLButtonElement | null>;
    menuId: string;
  }) => ReactNode;
  align?: "start" | "end";
}) {
  const [open, setOpen] = useState(false);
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

  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    const entries = [
      ...(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ??
        []),
    ];
    const index = entries.indexOf(document.activeElement as HTMLElement);
    if (event.key === "Escape") {
      event.preventDefault();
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
      {open && (
        <div
          ref={menu}
          id={menuId}
          className={`menu menu-pop menu-${align}`}
          role="menu"
          aria-label={label}
          onKeyDown={keys}
        >
          {items.map((item) => (
            <div key={item.label}>
              {item.separatorBefore && (
                <div className="menu-sep" role="separator" />
              )}
              <div
                role="menuitem"
                tabIndex={-1}
                className={`menu-item ${item.danger ? "danger" : ""}`.trim()}
                aria-disabled={item.lockedFor ? true : undefined}
                title={item.hint}
                onClick={(event) => {
                  event.stopPropagation();
                  if (item.lockedFor) return;
                  setOpen(false);
                  item.onSelect();
                }}
                onKeyDown={(event) => {
                  if (
                    (event.key === "Enter" || event.key === " ") &&
                    !item.lockedFor
                  ) {
                    event.preventDefault();
                    setOpen(false);
                    item.onSelect();
                  }
                }}
              >
                <Icon name={item.icon} />
                {item.label}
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
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="toasts" aria-live="polite">
        {toasts.map((toast) => (
          <Toast
            key={toast.id}
            toast={toast}
            onDismiss={() => dismiss(toast.id)}
          />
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

// ---------- Drawer ---------- //

/**
 * The single way to inspect one object. Docks beside the table from 1440px (no scrim, the table
 * stays live); below that it covers the table with a scrim that closes it. Esc closes it and the
 * caller returns focus to the row.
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
  useEffect(() => {
    ref.current?.focus();
  }, []);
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
  return (
    <>
      <div className="drawer-scrim" aria-hidden="true" onClick={onClose} />
      <aside
        className="drawer"
        aria-label={label}
        ref={ref}
        tabIndex={-1}
        onKeyDown={keys}
      >
        <div className="drawer-head">
          <div className="drawer-top">
            <span>{type}</span>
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
