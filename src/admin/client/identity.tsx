/**
 * Confirming it's you (design system: Confirm with identity). Destructive actions always ask; any
 * other request the server refuses with `step_up_required` asks in place and is sent again. A
 * passkey comes first; password and authenticator code are the fallback.
 */
import { type ReactNode, useId, useState } from "react";
import {
  ApiError,
  finishConfirmation,
  type Me,
  messageOf,
  sessionToken,
  signInWithPasskey,
  signInWithPassword,
  verifyTotp,
} from "./api.ts";
import { useAdmin } from "./session.tsx";
import { Button, FieldGroup, TextField } from "./ui/controls.tsx";
import { Icon } from "./ui/icons.tsx";
import { Dialog } from "./ui/overlays.tsx";

// ---------- Verifying ---------- //

/** How the admin is confirming: with a passkey, or with their password (and code). */
type Method = "passkey" | "password";

/** The method to offer first: a passkey when they have one. */
function firstMethod(me: Me): Method {
  return me.signIn.passkeys > 0 ? "passkey" : "password";
}

/**
 * Signs the admin in again, which gives them a fresh sign-in, then checks it's still them and
 * ends the session it replaced.
 */
async function verify(
  me: Me,
  method: Method,
  password: string,
  code: string,
): Promise<void> {
  const previous = await sessionToken();
  if (method === "passkey") {
    await signInWithPasskey();
  } else {
    if (me.signIn.twoFactor && !/^\d{6}$/.test(code.trim()))
      throw new ApiError(
        "Enter the 6-digit code from your authenticator app.",
        400,
        "code_missing",
      );
    const result = await signInWithPassword(me.email, password);
    if (result === "two-factor") await verifyTotp(code.trim(), false);
  }
  await finishConfirmation(me.id, previous);
}

/** State and fields for confirming it's you. */
function useIdentity() {
  const { me } = useAdmin();
  const [method, setMethod] = useState<Method>(firstMethod(me));
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  // A password confirms it's you only with a two-factor code: the dashboard needs one or a passkey
  const canUsePassword = me.signIn.password && me.signIn.twoFactor;

  const run = async () => {
    setError(null);
    try {
      await verify(me, method, password, code);
      return true;
    } catch (caught) {
      setError(
        method === "passkey"
          ? canUsePassword
            ? "That passkey wasn't accepted. Try again, or use your password and authenticator code."
            : "That passkey wasn't accepted. Try again."
          : messageOf(caught),
      );
      return false;
    }
  };

  const ready =
    method === "passkey" ||
    (password.length > 0 && (!me.signIn.twoFactor || code.trim().length === 6));

  const fields = (
    <IdentityFields
      me={me}
      method={method}
      onMethod={(next) => {
        setMethod(next);
        setError(null);
      }}
      password={password}
      onPassword={setPassword}
      code={code}
      onCode={setCode}
      error={error}
      canUsePassword={canUsePassword}
    />
  );
  return { method, run, ready, fields };
}

/** The step-up panel, or the password and code fields when the passkey isn't to hand. */
function IdentityFields({
  me,
  method,
  onMethod,
  password,
  onPassword,
  code,
  onCode,
  error,
  canUsePassword,
}: {
  me: Me;
  method: Method;
  onMethod(method: Method): void;
  password: string;
  onPassword(value: string): void;
  code: string;
  onCode(value: string): void;
  error: string | null;
  canUsePassword: boolean;
}) {
  return (
    <>
      {method === "passkey" ? (
        <div className="stepup">
          <Icon name="passkey" />
          <div>
            <div className="t">Your passkey is needed</div>
            <div className="d">
              You'll confirm with Touch ID, a security key or your phone.
            </div>
          </div>
        </div>
      ) : (
        <div className="stack">
          <FieldGroup label="Your password">
            {({ id }) => (
              <TextField
                id={id}
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(event) => onPassword(event.target.value)}
              />
            )}
          </FieldGroup>
          {me.signIn.twoFactor && (
            <FieldGroup label="Code from your authenticator app">
              {({ id }) => (
                <TextField
                  id={id}
                  mono
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={code}
                  onChange={(event) =>
                    onCode(event.target.value.replace(/\D/g, ""))
                  }
                />
              )}
            </FieldGroup>
          )}
        </div>
      )}
      {error && (
        <p className="help help-error" role="alert">
          <Icon name="alert" />
          {error}
        </p>
      )}
      {me.signIn.passkeys > 0 && canUsePassword && (
        <button
          type="button"
          className="linkbtn"
          onClick={() =>
            onMethod(method === "passkey" ? "password" : "passkey")
          }
        >
          {method === "passkey"
            ? "Use your password and authenticator code instead"
            : "Use your passkey instead"}
        </button>
      )}
    </>
  );
}

// ---------- Confirm with identity ---------- //

/**
 * Confirms a destructive action: names it and the object, lists what happens, asks for the target
 * to be typed when it's a delete, then asks for the passkey. The destructive button never starts
 * with focus.
 */
export function ConfirmDialog({
  title,
  body,
  consequences,
  typed,
  typedLabel,
  confirmLabel,
  busyLabel,
  onConfirm,
  onClose,
  children,
  closeOnSuccess = true,
}: {
  title: string;
  body: ReactNode;
  consequences?: string[];
  /** The text to type before the button works: an email, a name or a count. */
  typed?: string;
  typedLabel?: string;
  confirmLabel: string;
  busyLabel: string;
  /** Runs once the admin has confirmed it's them. Throwing keeps the dialog open with the error. */
  onConfirm(): Promise<void>;
  onClose(): void;
  /** Extra fields the action needs (a reason, say). */
  children?: ReactNode;
  /** False when `onConfirm` replaces this dialog itself (with a key shown once, say). */
  closeOnSuccess?: boolean;
}) {
  const identity = useIdentity();
  const descriptionId = useId();
  const [entered, setEntered] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const matches =
    !typed || entered.trim().toLowerCase() === typed.toLowerCase();

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      if (!(await identity.run())) return;
      await onConfirm();
      if (closeOnSuccess) onClose();
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title={title} onClose={onClose} alert describedBy={descriptionId}>
      <div id={descriptionId} className="stack-sm">
        <p>{body}</p>
        {consequences && consequences.length > 0 && (
          <ul>
            {consequences.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
      </div>
      {children}
      {typed && (
        <FieldGroup label={typedLabel ?? "Type to confirm"}>
          {({ id }) => (
            <TextField
              id={id}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              placeholder={typed}
              value={entered}
              onChange={(event) => setEntered(event.target.value)}
            />
          )}
        </FieldGroup>
      )}
      {identity.fields}
      {error && (
        <p className="help help-error" role="alert">
          <Icon name="alert" />
          {error}
        </p>
      )}
      <div className="dialog-actions">
        <Button kind="secondary" onClick={onClose} autoFocus={!typed}>
          Cancel
        </Button>
        <Button
          kind="danger-solid"
          icon={identity.method === "passkey" ? "passkey" : undefined}
          disabled={!matches || !identity.ready}
          busy={busy}
          busyLabel={busyLabel}
          onClick={confirm}
        >
          {confirmLabel}
        </Button>
      </div>
    </Dialog>
  );
}

/**
 * Asks in place when the server wants a fresh sign-in for something that isn't destructive
 * (saving a secret, say), then lets the request go again.
 */
export function StepUpDialog({ onDone }: { onDone(confirmed: boolean): void }) {
  const identity = useIdentity();
  const [busy, setBusy] = useState(false);
  const confirm = async () => {
    setBusy(true);
    const ok = await identity.run();
    setBusy(false);
    if (ok) onDone(true);
  };
  return (
    <Dialog title="Confirm it's you" onClose={() => onDone(false)}>
      <p>
        This change needs a recent sign-in. Confirm it's you and it goes
        through.
      </p>
      {identity.fields}
      <div className="dialog-actions">
        <Button kind="secondary" onClick={() => onDone(false)}>
          Cancel
        </Button>
        <Button
          kind="primary"
          icon={identity.method === "passkey" ? "passkey" : undefined}
          disabled={!identity.ready}
          busy={busy}
          busyLabel="Confirming"
          onClick={confirm}
          autoFocus
        >
          Confirm
        </Button>
      </div>
    </Dialog>
  );
}
