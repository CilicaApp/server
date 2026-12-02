/**
 * Pieces several pages share: role-locked menu items, filter chips, simple form dialogs and the
 * key shown once.
 */
import { type FormEvent, type ReactNode, useState } from "react";
import { ROLE_NAMES, roleFor, rolesWith } from "../../access.ts";
import type { Scope } from "../../../manage/scopes.ts";
import { messageOf } from "../api.ts";
import { useAdmin } from "../session.tsx";
import { Alert, Button, Check, CopyButton } from "../ui/controls.tsx";
import { Icon, type IconName } from "../ui/icons.tsx";
import { Dialog, Menu, type MenuItem } from "../ui/overlays.tsx";

// ---------- Role locks ---------- //

/** "Only Billing and Admin roles can change plans." */
export function lockHint(scope: Scope, doing: string): string {
  const names = rolesWith(scope).map((role) => ROLE_NAMES[role]);
  const list =
    names.length > 1
      ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`
      : names[0];
  return `Only ${list} roles can ${doing}.`;
}

/** A menu item the role may not use is shown locked, naming the role that can. */
export function useLockedItem() {
  const { access } = useAdmin();
  return (scope: Scope, doing: string, item: MenuItem): MenuItem =>
    access.can(scope)
      ? item
      : {
          ...item,
          lockedFor: ROLE_NAMES[roleFor(scope)],
          hint: lockHint(scope, doing),
        };
}

// ---------- Filter chips ---------- //

/**
 * A filter chip that opens a menu of values: outlined while it's "Any", filled with an × once
 * it's applied.
 */
export function FilterChip<T extends string>({
  name,
  value,
  options,
  onChange,
}: {
  name: string;
  value: T | "";
  options: ReadonlyArray<{ value: T; label: string; icon: IconName }>;
  onChange(value: T | ""): void;
}) {
  const current = options.find((option) => option.value === value);
  return (
    <span className="chip-wrap">
      <Menu
        label={`${name} filter`}
        align="start"
        items={options.map((option) => ({
          label: option.label,
          icon: option.icon,
          onSelect: () => onChange(option.value),
        }))}
        trigger={({ open, toggle, ref, menuId }) => (
          <button
            ref={ref}
            type="button"
            className={`fchip ${current ? "on" : ""}`.trim()}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls={open ? menuId : undefined}
            onClick={toggle}
          >
            <span>
              {name} {current ? "is " : ""}
              <b>{current ? current.label : "Any"}</b>
            </span>
            {!current && <Icon name="chev-d" />}
          </button>
        )}
      />
      {current && (
        <button
          type="button"
          className="fchip-x"
          aria-label={`Remove ${name.toLowerCase()} filter`}
          title="Remove filter"
          onClick={() => onChange("")}
        >
          <Icon name="x" />
        </button>
      )}
    </span>
  );
}

// ---------- Form dialogs ---------- //

/**
 * A dialog with a form: fields, an error line and Cancel and the primary action. `onSubmit`
 * throwing keeps it open with the error.
 */
export function FormDialog({
  title,
  intro,
  children,
  submitLabel,
  busyLabel,
  danger,
  disabled,
  onSubmit,
  onClose,
  wide,
  closeOnSuccess = true,
}: {
  title: string;
  intro?: ReactNode;
  children?: ReactNode;
  submitLabel: string;
  busyLabel: string;
  danger?: boolean;
  disabled?: boolean;
  onSubmit(): Promise<void>;
  onClose(): void;
  wide?: boolean;
  /** False when `onSubmit` replaces this dialog itself. */
  closeOnSuccess?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSubmit();
      if (closeOnSuccess) onClose();
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title={title} onClose={onClose} wide={wide}>
      <form className="stack" onSubmit={submit} noValidate>
        {intro && <p>{intro}</p>}
        {children}
        {error && (
          <p className="help help-error" role="alert">
            <Icon name="alert" />
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <Button kind="secondary" onClick={onClose} autoFocus={!children}>
            Cancel
          </Button>
          <Button
            type="submit"
            kind={danger ? "danger-solid" : "primary"}
            busy={busy}
            busyLabel={busyLabel}
            disabled={disabled}
          >
            {submitLabel}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

// ---------- Key shown once ---------- //

/**
 * A server-made secret, shown once (design system: Key shown once). Done waits until the admin
 * says it's stored; closing any other way asks first, because it can't be shown again.
 */
export function KeyShownOnce({
  title,
  secrets,
  badges,
  onDone,
}: {
  title: string;
  secrets: Array<{ label: string; value: string }>;
  badges?: ReactNode;
  onDone(): void;
}) {
  const [stored, setStored] = useState(false);
  const [leaving, setLeaving] = useState(false);
  if (leaving)
    return (
      <Dialog
        title="Close without copying?"
        onClose={() => setLeaving(false)}
        alert
      >
        <p>
          The key can't be shown again. If it's lost, you'll need to make a new
          one.
        </p>
        <div className="dialog-actions">
          <Button kind="secondary" autoFocus onClick={() => setLeaving(false)}>
            Go back to the key
          </Button>
          <Button kind="danger-solid" onClick={onDone}>
            Close without copying
          </Button>
        </div>
      </Dialog>
    );
  return (
    <Dialog
      title={title}
      onClose={() => (stored ? onDone() : setLeaving(true))}
      wide
    >
      <p>
        This is the only time it's shown. Store it in your secret manager now;
        if it's lost, make a new one.
      </p>
      {secrets.map((secret) => (
        <div className="fgroup" key={secret.label}>
          <span className="lbl">{secret.label}</span>
          <div className="keybox">
            <code>{secret.value}</code>
            <CopyButton text={secret.value} />
          </div>
        </div>
      ))}
      {badges && <div className="keymeta">{badges}</div>}
      <div className="setrow setrow-top">
        <div className="t" id="key-stored">
          I've stored this somewhere safe
        </div>
        <Check checked={stored} labelledBy="key-stored" onChange={setStored} />
      </div>
      <div className="dialog-actions">
        <Button kind="primary" disabled={!stored} onClick={onDone}>
          Done
        </Button>
      </div>
    </Dialog>
  );
}

/** Downloads JSON as a file, for exports. */
export function downloadJson(name: string, data: unknown): void {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
  );
  link.download = name;
  link.click();
  URL.revokeObjectURL(link.href);
}

/** An inline note about a section that can't be shown. */
export function SectionError({
  message,
  onRetry,
}: {
  message: string;
  onRetry(): void;
}) {
  return (
    <Alert
      tone="danger"
      title="Couldn't load this section"
      action={
        <Button size="sm" onClick={onRetry}>
          Try again
        </Button>
      }
    >
      {message}
    </Alert>
  );
}

/**
 * A short note across a settings row, about how this setting meets another or what happened to
 * it, with at most one action at its end. Danger notes are announced.
 */
export function Notice({
  tone,
  icon,
  action,
  children,
}: {
  tone: "warning" | "info" | "danger";
  icon: IconName;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      className={`snotice snotice-${tone}`}
      role={tone === "danger" ? "alert" : undefined}
    >
      <Icon name={icon} />
      <span>{children}</span>
      {action && <span className="act">{action}</span>}
    </div>
  );
}
