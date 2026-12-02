/**
 * The dashboard's controls, styled by the design system (admin.css holds every style; components
 * only set class names). Buttons, fields, switches, checkboxes, segmented controls, tabs, badges,
 * alerts and the empty, loading and error states.
 */
import {
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type SelectHTMLAttributes,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Icon, type IconName } from "./icons.tsx";
import { Keycap, useShortcut } from "./shortcuts.tsx";

// ---------- Buttons ---------- //

/** Button kinds from the design system's table. */
export type ButtonKind =
  "primary" | "secondary" | "quiet" | "danger" | "danger-solid";

/**
 * A button. While `busy` it keeps its width, shows a spinner and the present-participle label. A
 * `shortcut` key shows as a keycap and presses the button from anywhere on the page.
 */
export function Button({
  kind = "secondary",
  size,
  icon,
  busy,
  busyLabel,
  block,
  shortcut,
  className = "",
  children,
  disabled,
  type = "button",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  kind?: ButtonKind;
  size?: "sm" | "lg";
  icon?: IconName;
  busy?: boolean;
  busyLabel?: string;
  block?: boolean;
  shortcut?: string;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  useShortcut(
    disabled || busy ? undefined : shortcut,
    () => ref.current?.click(),
    ref,
  );
  const classes = [
    "btn",
    `btn-${kind}`,
    size ? `btn-${size}` : "",
    block ? "btn-block" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <button
      ref={ref}
      type={type}
      className={classes}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      aria-keyshortcuts={shortcut}
      {...rest}
    >
      {busy ? (
        <span className="spin" aria-hidden="true" />
      ) : (
        icon && <Icon name={icon} />
      )}
      {busy && busyLabel ? busyLabel : children}
      {shortcut && <Keycap>{shortcut.toUpperCase()}</Keycap>}
    </button>
  );
}

/**
 * A destructive action confirmed by a second click (design system: Two-click confirm). The first
 * click turns the button into its confirming state in place: both labels share one grid cell, so
 * the button never changes size and its text never moves. It settles back after four seconds, on
 * Escape, or when focus leaves it. Permanent deletes use `ConfirmDialog` instead.
 */
export function ConfirmButton({
  icon,
  size = "sm",
  kind = "danger",
  busy,
  shortcut,
  confirmLabel,
  onConfirm,
  children,
  disabled,
  title,
}: {
  icon?: IconName;
  size?: "sm" | "md";
  /** How it looks at rest; every kind turns solid danger while confirming. */
  kind?: "danger" | "secondary" | "quiet";
  busy?: boolean;
  shortcut?: string;
  confirmLabel: string;
  onConfirm(): void;
  children: string;
  disabled?: boolean;
  title?: string;
}) {
  const [armed, setArmed] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(timer);
  }, [armed]);
  useShortcut(
    disabled || busy ? undefined : shortcut,
    () => ref.current?.click(),
    ref,
  );
  const press = () => {
    if (!armed) {
      setArmed(true);
      return;
    }
    setArmed(false);
    onConfirm();
  };
  return (
    <button
      ref={ref}
      type="button"
      className={[
        "btn",
        "arm",
        kind === "quiet" ? "btn-quiet arm-quiet" : `btn-${kind}`,
        size === "sm" ? "btn-sm" : "",
        armed ? "armed" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      aria-keyshortcuts={shortcut}
      title={title}
      onClick={press}
      onBlur={() => setArmed(false)}
      onKeyDown={(event) => {
        if (event.key === "Escape" && armed) {
          event.stopPropagation();
          setArmed(false);
        }
      }}
    >
      {busy ? (
        <span className="spin" aria-hidden="true" />
      ) : (
        icon && <Icon name={icon} />
      )}
      <span className="arm-l">
        <span className="arm-a" aria-hidden={armed}>
          {children}
        </span>
        <span className="arm-b" aria-hidden={!armed}>
          {confirmLabel}
        </span>
      </span>
      <span className="sr" aria-live="polite">
        {armed ? `Press again to confirm: ${confirmLabel}` : ""}
      </span>
      {shortcut && <Keycap>{shortcut.toUpperCase()}</Keycap>}
    </button>
  );
}

/** A glyph-only button. Its label is both the accessible name and the tooltip. */
export function IconButton({
  icon,
  label,
  className = "",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  icon: IconName;
  label: string;
}) {
  return (
    <button
      type="button"
      className={`iconbtn ${className}`.trim()}
      aria-label={label}
      title={label}
      {...rest}
    >
      <Icon name={icon} />
    </button>
  );
}

/** Copies text, then shows a check and "Copied" for 1.6 s. */
export function CopyButton({
  text,
  label = "Copy",
  quiet,
}: {
  text: string;
  label?: string;
  quiet?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async () => {
    await navigator.clipboard.writeText(text).then(
      () => setCopied(true),
      () => undefined,
    );
  };
  if (quiet)
    return (
      <button
        type="button"
        className="iconbtn iconbtn-xs"
        aria-label={copied ? "Copied" : label}
        title={copied ? "Copied" : label}
        onClick={copy}
      >
        <Icon
          name={copied ? "check" : "copy"}
          className={copied ? "copied" : ""}
        />
      </button>
    );
  return (
    <button type="button" className="btn btn-secondary btn-sm" onClick={copy}>
      <Icon
        name={copied ? "check" : "copy"}
        className={copied ? "copied" : ""}
      />
      <span aria-live="polite">{copied ? "Copied" : label}</span>
    </button>
  );
}

// ---------- Fields ---------- //

/** A label above its field, with help or an error below. */
export function FieldGroup({
  label,
  help,
  error,
  children,
  id,
}: {
  label: ReactNode;
  help?: ReactNode;
  error?: string | null;
  children: (props: {
    id: string;
    describedBy?: string;
    invalid: boolean;
  }) => ReactNode;
  id?: string;
}) {
  const generated = useId();
  const fieldId = id ?? generated;
  const helpId = `${fieldId}-help`;
  return (
    <div className="fgroup">
      <label className="lbl" htmlFor={fieldId}>
        {label}
      </label>
      {children({
        id: fieldId,
        describedBy: help || error ? helpId : undefined,
        invalid: !!error,
      })}
      {error ? (
        <p className="help help-error" id={helpId} role="alert">
          <Icon name="alert" />
          {error}
        </p>
      ) : (
        help && (
          <p className="help" id={helpId}>
            {help}
          </p>
        )
      )}
    </div>
  );
}

/** A text field: the sunken well with an optional leading icon and trailing control. */
export function TextField({
  icon,
  end,
  invalid,
  mono,
  className = "",
  ...input
}: InputHTMLAttributes<HTMLInputElement> & {
  icon?: IconName;
  end?: ReactNode;
  invalid?: boolean;
  mono?: boolean;
}) {
  const classes = [
    "field",
    invalid ? "field-error" : "",
    mono ? "field-mono" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={classes}>
      {icon && <Icon name={icon} />}
      <input aria-invalid={invalid || undefined} {...input} />
      {end}
    </div>
  );
}

/** A native select styled as a field. */
export function SelectField({
  options,
  className = "",
  ...select
}: SelectHTMLAttributes<HTMLSelectElement> & {
  options: ReadonlyArray<{ value: string; label: string }>;
}) {
  return (
    <div className={`field field-select ${className}`.trim()}>
      <select {...select}>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

/**
 * A value fixed by the environment: it keeps the field's shape and shows the value plainly (not
 * dimmed), is focusable and read-only, and names the variable to change.
 */
export function LockedField({
  value,
  variable,
  labelledBy,
  mono,
}: {
  value: ReactNode;
  variable: string;
  labelledBy: string;
  mono?: boolean;
}) {
  const helpId = useId();
  return (
    <div>
      <div
        className={`field field-locked ${mono ? "field-mono" : ""}`}
        role="textbox"
        aria-readonly="true"
        aria-labelledby={labelledBy}
        aria-describedby={helpId}
        tabIndex={0}
      >
        <span className="val">{value}</span>
        <Icon name="lock" />
      </div>
      <p className="help help-lock" id={helpId}>
        Set by <code>{variable}</code> in the environment. Change it there and
        restart the server.
      </p>
    </div>
  );
}

/** A secret being typed. Reveal shows only what's typed now, never a stored value. */
export function SecretInput({
  id,
  value,
  onChange,
  labelledBy,
  placeholder,
  invalid,
}: {
  id?: string;
  value: string;
  onChange(value: string): void;
  labelledBy?: string;
  placeholder?: string;
  invalid?: boolean;
}) {
  const [shown, setShown] = useState(false);
  return (
    <TextField
      id={id}
      icon="key"
      mono
      invalid={invalid}
      type={shown ? "text" : "password"}
      value={value}
      placeholder={placeholder}
      aria-labelledby={labelledBy}
      autoComplete="off"
      spellCheck={false}
      onChange={(event) => onChange(event.target.value)}
      end={
        <button
          type="button"
          className="iconbtn"
          aria-label={shown ? "Hide key" : "Show key"}
          title={shown ? "Hide key" : "Show key"}
          aria-pressed={shown}
          onClick={() => setShown(!shown)}
        >
          <Icon name={shown ? "eye-off" : "eye"} />
        </button>
      }
    />
  );
}

/**
 * The app's switch, labelled by its row's text. While `busy` (a change the server is still carrying
 * out, such as turning the web editor on) it shows a spinner in its knob, says so to assistive
 * technology, and ignores presses.
 */
export function Switch({
  checked,
  onChange,
  labelledBy,
  label,
  disabled,
  busy,
  describedBy,
}: {
  checked: boolean;
  onChange(checked: boolean): void;
  labelledBy?: string;
  label?: string;
  disabled?: boolean;
  busy?: boolean;
  describedBy?: string;
}) {
  return (
    <button
      type="button"
      className="switch"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      aria-label={label}
      aria-busy={busy || undefined}
      aria-disabled={busy || undefined}
      disabled={disabled}
      onClick={() => !busy && onChange(!checked)}
    />
  );
}

/** A checkbox with the app's drawn tick, or a dash when some rows are checked. */
export function Check({
  checked,
  onChange,
  label,
  labelledBy,
  tabIndex,
  id,
}: {
  checked: boolean | "mixed";
  onChange(checked: boolean): void;
  label?: string;
  labelledBy?: string;
  tabIndex?: number;
  id?: string;
}) {
  return (
    <button
      type="button"
      id={id}
      className="check"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      aria-labelledby={labelledBy}
      tabIndex={tabIndex}
      onClick={(event) => {
        event.stopPropagation();
        onChange(checked !== true);
      }}
    >
      <svg className="t" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M20 6 9 17l-5-5" />
      </svg>
      <svg className="m" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M6 12h12" />
      </svg>
    </button>
  );
}

// ---------- Segmented control and tabs ---------- //

/** Places a moving indicator under the selected child of `container`, as one element that travels. */
function useIndicator(
  container: React.RefObject<HTMLElement | null>,
  indicator: React.RefObject<HTMLElement | null>,
  selector: string,
  inset: number,
  deps: unknown[],
) {
  useLayoutEffect(() => {
    const place = () => {
      const on = container.current?.querySelector<HTMLElement>(selector);
      const bar = indicator.current;
      if (!on || !bar) return;
      bar.style.width = `${on.offsetWidth - inset * 2}px`;
      bar.style.transform = `translateX(${on.offsetLeft + inset}px)`;
    };
    place();
    const observer = new ResizeObserver(place);
    if (container.current) observer.observe(container.current);
    return () => observer.disconnect();
  }, deps);
}

/**
 * Switches a filter or period in place: one thumb that slides between options. `iconOnly` shows
 * each option's icon and keeps its label for the tooltip and screen readers.
 */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
  disabled,
  iconOnly,
}: {
  options: ReadonlyArray<{ value: T; label: string; icon?: IconName }>;
  value: T;
  onChange(value: T): void;
  label: string;
  disabled?: boolean;
  iconOnly?: boolean;
}) {
  const group = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLSpanElement>(null);
  useIndicator(group, thumb, 'button[aria-pressed="true"]', 0, [value]);
  return (
    <div className="seg" role="group" aria-label={label} ref={group}>
      <span className="seg-thumb" aria-hidden="true" ref={thumb} />
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          aria-label={iconOnly ? option.label : undefined}
          title={iconOnly ? option.label : undefined}
          disabled={disabled}
          onClick={() => onChange(option.value)}
        >
          {option.icon && <Icon name={option.icon} />}
          {!iconOnly && option.label}
        </button>
      ))}
    </div>
  );
}

/** Sections of one object, following the WAI-ARIA tabs pattern (arrow keys move and select). */
export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
  label,
  idBase,
}: {
  tabs: ReadonlyArray<{ value: T; label: string; count?: number }>;
  value: T;
  onChange(value: T): void;
  label: string;
  idBase: string;
}) {
  const list = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLSpanElement>(null);
  useIndicator(list, bar, '[aria-selected="true"]', 8, [value, tabs.length]);
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const index = tabs.findIndex((tab) => tab.value === value);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? tabs.length - 1
          : (index + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) %
            tabs.length;
    onChange(tabs[next]!.value);
    list.current
      ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
      [next]?.focus();
  };
  return (
    <div
      className="tabs"
      role="tablist"
      aria-label={label}
      ref={list}
      onKeyDown={move}
    >
      {tabs.map((tab) => (
        <button
          key={tab.value}
          type="button"
          role="tab"
          id={`${idBase}-tab-${tab.value}`}
          aria-controls={`${idBase}-panel`}
          aria-selected={tab.value === value}
          tabIndex={tab.value === value ? 0 : -1}
          onClick={() => onChange(tab.value)}
        >
          {tab.label}
          {tab.count !== undefined && (
            <span className="count">{tab.count}</span>
          )}
        </button>
      ))}
      <span className="ink-bar" aria-hidden="true" ref={bar} />
    </div>
  );
}

// ---------- Badges ---------- //

/** The five status meanings, always colour plus icon plus word. */
export type Tone = "success" | "warning" | "danger" | "info" | "neutral";

/** A status badge. */
export function Badge({
  tone,
  icon,
  children,
  inline,
}: {
  tone: Tone;
  icon?: IconName;
  children: ReactNode;
  inline?: boolean;
}) {
  return (
    <span className={`badge b-${tone} ${inline ? "badge-inline" : ""}`.trim()}>
      {icon && <Icon name={icon} />}
      {children}
    </span>
  );
}

/** A role tag: neutral, squarer, with the role's icon. */
export function RoleTag({ role }: { role: string }) {
  const icons: Record<string, IconName> = {
    owner: "crown",
    admin: "shield",
    support: "buoy",
    billing: "receipt",
  };
  const names: Record<string, string> = {
    owner: "Owner",
    admin: "Admin",
    support: "Support",
    billing: "Billing",
  };
  if (!icons[role]) return null;
  return (
    <span className="role">
      <Icon name={icons[role]!} />
      {names[role]}
    </span>
  );
}

/** A plan pill: the plan's name, then add-ons in a quieter ink. */
export function PlanPill({
  name,
  addons = [],
}: {
  name: string;
  addons?: string[];
}) {
  return (
    <span className="plan">
      <b>{name}</b>
      {addons.map((addon) => (
        <span className="plus" key={addon}>
          + {addon}
        </span>
      ))}
    </span>
  );
}

/** A small count. `attention` turns it to the warning colours. */
export function Count({
  value,
  attention,
  label,
}: {
  value: number;
  attention?: boolean;
  label?: string;
}) {
  return (
    <span
      className={`count ${attention ? "count-attn" : ""}`.trim()}
      aria-label={label}
    >
      {value}
    </span>
  );
}

// ---------- Alerts and states ---------- //

/** An inline alert: a full tint, the status icon, a title, what to do, and at most one action. */
export function Alert({
  tone,
  title,
  children,
  action,
  icon,
}: {
  tone: "info" | "warning" | "danger" | "success" | "sealed";
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  icon?: IconName;
}) {
  const icons: Record<typeof tone, IconName> = {
    info: "info",
    warning: "warn",
    danger: "alert",
    success: "ok",
    sealed: "lock",
  };
  return (
    <div
      className={`alert a-${tone}`}
      role={tone === "danger" ? "alert" : undefined}
    >
      <Icon name={icon ?? icons[tone]} />
      <div>
        <div className="t">{title}</div>
        {children && <div className="d">{children}</div>}
      </div>
      {action ? <div className="act">{action}</div> : <span />}
    </div>
  );
}

/** A centred state inside a panel: empty, filtered empty or failed. */
export function State({
  icon,
  title,
  children,
  actions,
  bad,
}: {
  icon: IconName;
  title: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  bad?: boolean;
}) {
  return (
    <div className="state">
      <span className={`glyph ${bad ? "bad" : ""}`.trim()}>
        <Icon name={icon} />
      </span>
      <div className="t">{title}</div>
      {children && <div className="d">{children}</div>}
      {actions && <div className="btn-group">{actions}</div>}
    </div>
  );
}

/** A loading block at the final size of what it stands for. Shown only after 300 ms. */
export function Skeleton({
  width,
  circle,
}: {
  width?: string;
  circle?: boolean;
}) {
  return (
    <span
      className={`sk ${circle ? "c" : ""} ${width ? `w-${width}` : ""}`.trim()}
      aria-hidden="true"
    />
  );
}

/** True once `active` has stayed true for `delay` ms, so fast loads never flash a skeleton. */
export function useDelayed(active: boolean, delay = 300): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!active) {
      setShown(false);
      return;
    }
    const timer = setTimeout(() => setShown(true), delay);
    return () => clearTimeout(timer);
  }, [active, delay]);
  return shown;
}

/** A meter for part of a whole with a limit. */
export function Meter({
  percent,
  label,
  warn,
}: {
  percent: number;
  label: string;
  warn?: boolean;
}) {
  const clamped = Math.max(0, Math.min(100, percent));
  const bar = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (bar.current) bar.current.style.width = `${clamped}%`;
  }, [clamped]);
  return (
    <div
      className="meter"
      role="meter"
      aria-label={label}
      aria-valuenow={Math.round(clamped * 10) / 10}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <i className={warn ? "warn" : ""} ref={bar} />
    </div>
  );
}
