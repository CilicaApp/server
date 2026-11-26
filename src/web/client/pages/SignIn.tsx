import { useEffect, useState } from "react";
import {
  ApiError,
  getSession,
  resendConfirmation,
  sendSignInLink,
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
  Divider,
  Field,
  Form,
  Loading,
  Notice,
  PageLink,
  PasswordField,
  Step,
  useServer,
} from "../ui.tsx";

/** Which part of signing in the person is on. */
type Stage = "checking" | "form" | "link-sent" | "two-factor" | "unconfirmed";

/** Sign in with a password, an emailed link or a passkey, then go back to `next`. */
export function SignInPage({ params }: { params: URLSearchParams }) {
  const server = useServer();
  const next = safeNextPath(params.get("next"));
  const destination = next ?? "/welcome";

  const [stage, setStage] = useState<Stage>("checking");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [emailError, setEmailError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(
    params.get("error")
      ? "That sign-in link has expired or was already used. Ask for a new one below."
      : null,
  );
  const [busy, setBusy] = useState<"password" | "link" | "passkey" | null>(
    null,
  );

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

  /** The email field must look like an email before anything is sent. */
  const checkEmail = (): boolean => {
    const ok = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
    setEmailError(
      ok ? null : "Enter the email address you use for this server.",
    );
    return ok;
  };

  const withPassword = () => {
    if (!checkEmail()) return;
    if (!password) {
      setError("Enter your password, or use another way to sign in.");
      return;
    }
    void attempt("password", async () => {
      const result = await signInWithPassword(email.trim(), password);
      if (result === "two-factor") setStage("two-factor");
      else navigate(destination, { replace: true });
    });
  };

  const withLink = () => {
    if (!checkEmail()) return;
    void attempt("link", async () => {
      await sendSignInLink(
        email.trim(),
        destination,
        withNext("/signin", next),
      );
      setStage("link-sent");
    });
  };

  const withPasskey = () =>
    void attempt("passkey", async () => {
      await signInWithPasskey(next);
      navigate(destination, { replace: true });
    });

  // ---------- Stages ---------- //

  if (stage === "checking") return <Loading />;

  if (stage === "link-sent") {
    return (
      <Step
        title="Check your email"
        lead={
          <>
            We sent a sign-in link to <strong>{email.trim()}</strong>. It works
            once and expires in 10 minutes. You can close this tab once you've
            opened it.
          </>
        }
      >
        <Button
          variant="ghost"
          icon={<ArrowLeftIcon size={16} />}
          onClick={() => setStage("form")}
        >
          Use a different email
        </Button>
      </Step>
    );
  }

  if (stage === "two-factor") {
    return (
      <TwoFactorStep
        onDone={() => navigate(destination, { replace: true })}
        onRestart={() => {
          setPassword("");
          setStage("form");
        }}
      />
    );
  }

  if (stage === "unconfirmed") {
    return (
      <UnconfirmedStep
        email={email.trim()}
        callbackURL={withNext("/welcome", next)}
        onBack={() => setStage("form")}
      />
    );
  }

  const { password: passwordOn, magicLink: linkOn } = server.signIn;
  const canSignUp = server.signUp === "open" || server.signUp === "domains";

  return (
    <Step title={`Sign in to ${server.name}`}>
      <Notice>{error}</Notice>
      <Form
        onSubmit={passwordOn ? withPassword : linkOn ? withLink : withPasskey}
      >
        {(passwordOn || linkOn) && (
          <Field
            label="Email"
            type="email"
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
        )}
        {passwordOn && (
          <PasswordField
            label="Password"
            autoComplete="current-password"
            value={password}
            onChange={setPassword}
            aside={
              <PageLink href="/forgot-password">Forgot password?</PageLink>
            }
          />
        )}
        {passwordOn ? (
          <Button type="submit" variant="primary" loading={busy === "password"}>
            Sign in
          </Button>
        ) : linkOn ? (
          <Button
            type="submit"
            variant="primary"
            loading={busy === "link"}
            icon={<MailIcon size={16} />}
          >
            Email me a sign-in link
          </Button>
        ) : null}
      </Form>

      {(passwordOn || linkOn) && <Divider>or</Divider>}
      <div className="stack">
        {passwordOn && linkOn && (
          <Button
            loading={busy === "link"}
            icon={<MailIcon size={16} />}
            onClick={withLink}
          >
            Email me a sign-in link
          </Button>
        )}
        <Button
          variant={passwordOn || linkOn ? "secondary" : "primary"}
          loading={busy === "passkey"}
          icon={<KeyIcon size={16} />}
          onClick={withPasskey}
        >
          Sign in with a passkey
        </Button>
      </div>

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
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const trimmed = code.replace(/\s/g, "");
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
      else await verifyTotp(trimmed, false);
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
    >
      <Notice>{error}</Notice>
      <Form onSubmit={() => void submit()}>
        <Field
          label={useBackup ? "Backup code" : "Code"}
          className="input-code"
          inputMode={useBackup ? "text" : "numeric"}
          autoFocus
          autoComplete="one-time-code"
          autoCapitalize="off"
          spellCheck={false}
          maxLength={useBackup ? 32 : 6}
          value={code}
          onChange={(value) =>
            setCode(useBackup ? value : value.replace(/\D/g, ""))
          }
        />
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
    >
      <Notice>{error}</Notice>
      <Notice tone="info">
        {state === "sent"
          ? "Sent. Check your inbox, and your spam folder if it isn't there."
          : null}
      </Notice>
      <div className="stack">
        <Button
          variant="primary"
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
