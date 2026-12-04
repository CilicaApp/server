import { useEffect, useState } from "react";
import {
  ApiError,
  getSession,
  resendConfirmation,
  signInWithPasskey,
  signInWithPassword,
  verifyBackupCode,
  verifyTotp,
} from "../api.ts";
import { ArrowLeftIcon, KeyIcon, MailIcon } from "../icons.tsx";
import { safeNextPath, withNext } from "../../paths.ts";
import { navigate } from "../router.ts";
import {
  Button,
  CodeInput,
  Divider,
  Field,
  Form,
  Loading,
  Notice,
  OpenInbox,
  PageLink,
  PasswordField,
  Step,
  useServer,
} from "../ui.tsx";

/** Which part of signing in the person is on. */
type Stage = "checking" | "form" | "two-factor" | "unconfirmed";

/** Whether `email` looks like an email address. */
const looksLikeEmail = (email: string) =>
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());

/**
 * Sign in with an email and password, or a passkey, on one page, then go back to `next`. On a new
 * device this is all it takes: the same password (or passkey) also unlocks the person's notes.
 */
export function SignInPage({ params }: { params: URLSearchParams }) {
  const server = useServer();
  const next = safeNextPath(params.get("next"));
  // Where to go once signed in: back to `next`, or the server's root, which picks the web editor
  // or the desktop app. Email confirmation links come back through /signed-in first
  const destination = next ?? "/";
  const confirmCallback = withNext("/signed-in", next);

  const [stage, setStage] = useState<Stage>("checking");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [emailError, setEmailError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"password" | "passkey" | null>(null);

  // Someone already signed in goes straight on
  useEffect(() => {
    getSession()
      .then((user) =>
        user ? navigate(destination, { replace: true }) : setStage("form"),
      )
      .catch(() => setStage("form"));
  }, [destination]);

  /** Runs one sign-in attempt, showing its error in place. */
  const attempt = async (
    kind: NonNullable<typeof busy>,
    action: () => Promise<void>,
  ) => {
    setBusy(kind);
    setError(null);
    try {
      await action();
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "EMAIL_NOT_VERIFIED") {
        setStage("unconfirmed");
      } else {
        setError(caught instanceof ApiError ? caught.message : String(caught));
      }
    } finally {
      setBusy(null);
    }
  };

  const withPassword = () => {
    // The email must look like one, and a password must be there, before anything is sent
    const emailOk = looksLikeEmail(email);
    setEmailError(
      emailOk ? null : "Enter the email address you use for this server.",
    );
    if (!emailOk) return;
    if (!password) {
      setError(
        server.signIn.passkey
          ? "Enter your password, or sign in with a passkey."
          : "Enter your password.",
      );
      return;
    }
    void attempt("password", async () => {
      const result = await signInWithPassword(email.trim(), password, next);
      if (result === "two-factor") setStage("two-factor");
      else navigate(destination, { replace: true });
    });
  };

  const withPasskey = () =>
    void attempt("passkey", async () => {
      await signInWithPasskey(next);
      navigate(destination, { replace: true });
    });

  /** Back to the form, keeping the email but not the password. */
  const restart = () => {
    setPassword("");
    setError(null);
    setStage("form");
  };

  const { password: passwordOn, passkey: passkeyOn } = server.signIn;

  // ---------- Stages ---------- //

  if (stage === "checking") return <Loading />;

  if (stage === "two-factor") {
    return (
      <TwoFactorStep
        onDone={() => navigate(destination, { replace: true })}
        onRestart={restart}
      />
    );
  }

  if (stage === "unconfirmed") {
    return (
      <UnconfirmedStep
        email={email.trim()}
        callbackURL={confirmCallback}
        onBack={restart}
      />
    );
  }

  const canSignUp = server.signUp === "open" || server.signUp === "domains";

  return (
    <Step title={`Sign in to ${server.name}`} art="key">
      <Notice>{error}</Notice>
      {passwordOn && (
        <Form onSubmit={withPassword}>
          <Field
            label="Email"
            type="email"
            name="username"
            autoComplete="username"
            autoCapitalize="off"
            spellCheck={false}
            autoFocus
            value={email}
            onChange={(value) => {
              setEmail(value);
              setEmailError(null);
            }}
            error={emailError}
          />
          <PasswordField
            label="Password"
            autoComplete="current-password"
            value={password}
            onChange={setPassword}
            aside={
              <PageLink href="/forgot-password">Forgot password?</PageLink>
            }
          />
          <Button type="submit" variant="primary" loading={busy === "password"}>
            Sign in
          </Button>
        </Form>
      )}

      {passkeyOn && (
        <>
          {passwordOn && <Divider>or</Divider>}
          <Button
            variant={passwordOn ? "secondary" : "primary"}
            loading={busy === "passkey"}
            icon={<KeyIcon size={16} />}
            onClick={withPasskey}
          >
            Sign in with a passkey
          </Button>
        </>
      )}

      {canSignUp && (
        <p className="aside">
          New to {server.name}?{" "}
          <PageLink href={withNext("/signup", next)}>
            Create an account
          </PageLink>
        </p>
      )}
    </Step>
  );
}

// ---------- Two-factor ---------- //

/** The second step for accounts with two-factor authentication: a code from an authenticator app. */
function TwoFactorStep({
  onDone,
  onRestart,
}: {
  onDone: () => void;
  onRestart: () => void;
}) {
  const [useBackup, setUseBackup] = useState(false);
  const [code, setCode] = useState("");
  const [trust, setTrust] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (value = code) => {
    const trimmed = value.replace(/\s/g, "");
    if (!useBackup && !/^\d{6}$/.test(trimmed)) {
      setError("Enter the 6-digit code from your authenticator app.");
      return;
    }
    if (useBackup && !trimmed) {
      setError("Enter one of your backup codes.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (useBackup) await verifyBackupCode(trimmed);
      else await verifyTotp(trimmed, trust);
      onDone();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : String(caught));
      setCode("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Step
      key={useBackup ? "backup" : "totp"}
      title={useBackup ? "Enter a backup code" : "Enter your code"}
      lead={
        useBackup
          ? "Use one of the backup codes you saved when you turned on two-factor authentication. Each works once."
          : "Open your authenticator app and enter the 6-digit code for this server."
      }
      art="phone"
    >
      <Notice>{error}</Notice>
      <Form onSubmit={() => void submit()}>
        {useBackup ? (
          <Field
            label="Backup code"
            className="input-code"
            autoFocus
            autoComplete="one-time-code"
            autoCapitalize="off"
            spellCheck={false}
            maxLength={32}
            value={code}
            onChange={setCode}
          />
        ) : (
          <CodeInput
            label="6-digit code"
            length={6}
            inputMode="numeric"
            autoFocus
            autoComplete="one-time-code"
            value={code}
            hint="We'll check it as soon as all six digits are in."
            onChange={(value) => {
              const digits = value.replace(/\D/g, "").slice(0, 6);
              setCode(digits);
              // A full code goes straight in, so pasting is one step
              if (digits.length === 6 && !busy) void submit(digits);
            }}
          />
        )}
        {!useBackup && (
          <label className="check">
            <input
              type="checkbox"
              checked={trust}
              onChange={(event) => setTrust(event.target.checked)}
            />
            Don't ask again on this browser for 30 days
          </label>
        )}
        <Button type="submit" variant="primary" loading={busy}>
          Continue
        </Button>
      </Form>
      <div className="row">
        <Button
          variant="ghost"
          onClick={() => {
            setUseBackup((backup) => !backup);
            setCode("");
            setError(null);
          }}
        >
          {useBackup ? "Use your authenticator app" : "Use a backup code"}
        </Button>
        <Button variant="ghost" onClick={onRestart}>
          Start over
        </Button>
      </div>
    </Step>
  );
}

// ---------- Unconfirmed email ---------- //

/** Shown when a password is right but the email address hasn't been confirmed yet. */
function UnconfirmedStep({
  email,
  callbackURL,
  onBack,
}: {
  email: string;
  callbackURL: string;
  onBack: () => void;
}) {
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);

  const resend = async () => {
    setState("sending");
    setError(null);
    try {
      await resendConfirmation(email, callbackURL);
      setState("sent");
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : String(caught));
      setState("idle");
    }
  };

  return (
    <Step
      title="Confirm your email first"
      lead={
        <>
          Before you can sign in, open the confirmation link we emailed to{" "}
          <strong>{email}</strong>.
        </>
      }
      art="mail"
    >
      <Notice>{error}</Notice>
      <Notice tone="info">
        {state === "sent"
          ? "Sent. Check your inbox, and your spam folder if it isn't there."
          : null}
      </Notice>
      <div className="stack">
        <OpenInbox email={email} variant="secondary" />
        <Button
          variant={state === "sent" ? "secondary" : "primary"}
          loading={state === "sending"}
          disabled={state === "sent"}
          icon={<MailIcon size={16} />}
          onClick={() => void resend()}
        >
          {state === "sent" ? "Link sent" : "Send the link again"}
        </Button>
        <Button
          variant="ghost"
          icon={<ArrowLeftIcon size={16} />}
          onClick={onBack}
        >
          Back to sign in
        </Button>
      </div>
    </Step>
  );
}
