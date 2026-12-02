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
  CodeInput,
  Divider,
  EmailChip,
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
type Stage =
  | "checking"
  | "email"
  | "password"
  | "link-sent"
  | "two-factor"
  | "unconfirmed";

/** Whether `email` looks like an email address. */
const looksLikeEmail = (email: string) =>
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());

/**
 * Sign in with a password, an emailed link or a passkey, then go back to `next`. The email comes
 * first on its own; the next step offers only what fits (a password, a link), with the address in
 * a chip that leads back to change it.
 */
export function SignInPage({ params }: { params: URLSearchParams }) {
  const server = useServer();
  const next = safeNextPath(params.get("next"));
  // Where to go once signed in: back to `next`, or the server's root, which picks the web editor
  // or the desktop app. Emailed links come back through /signed-in first
  const destination = next ?? "/";
  const linkCallback = withNext("/signed-in", next);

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
        user ? navigate(destination, { replace: true }) : setStage("email"),
      )
      .catch(() => setStage("email"));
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
    const ok = looksLikeEmail(email);
    setEmailError(
      ok ? null : "Enter the email address you use for this server.",
    );
    return ok;
  };

  const withPassword = () => {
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
        linkCallback,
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

  /** Back to the email step, keeping what was typed there. */
  const changeEmail = () => {
    setPassword("");
    setError(null);
    setStage("email");
  };

  const {
    password: passwordOn,
    magicLink: linkOn,
    passkey: passkeyOn,
  } = server.signIn;

  // ---------- Stages ---------- //

  if (stage === "checking") return <Loading />;

  if (stage === "link-sent") {
    return (
      <LinkSentStep
        email={email.trim()}
        onResend={() =>
          sendSignInLink(email.trim(), linkCallback, withNext("/signin", next))
        }
        onBack={changeEmail}
      />
    );
  }

  if (stage === "two-factor") {
    return (
      <TwoFactorStep
        onDone={() => navigate(destination, { replace: true })}
        onRestart={changeEmail}
      />
    );
  }

  if (stage === "unconfirmed") {
    return (
      <UnconfirmedStep
        email={email.trim()}
        callbackURL={linkCallback}
        onBack={changeEmail}
      />
    );
  }

  if (stage === "password") {
    return (
      <Step key="password" title="Enter your password" art="lock">
        <EmailChip email={email.trim()} onChange={changeEmail} />
        <Notice>{error}</Notice>
        <Form onSubmit={withPassword}>
          {/* The address again, unseen, so password managers save the pair */}
          <input
            type="email"
            name="username"
            autoComplete="username"
            value={email.trim()}
            readOnly
            hidden
          />
          <PasswordField
            label="Password"
            autoComplete="current-password"
            autoFocus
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
        {linkOn && (
          <>
            <Divider>or</Divider>
            <Button
              loading={busy === "link"}
              icon={<MailIcon size={16} />}
              onClick={withLink}
            >
              Email me a sign-in link
            </Button>
          </>
        )}
      </Step>
    );
  }

  const canSignUp = server.signUp === "open" || server.signUp === "domains";
  const byEmail = passwordOn || linkOn;

  return (
    <Step
      key="email"
      title={`Sign in to ${server.name}`}
      lead={
        byEmail
          ? passwordOn
            ? "Use the account you made on this server. Your password comes next."
            : "Use the account you made on this server. We'll email you a link to sign in."
          : undefined
      }
      art="key"
    >
      <Notice>{error}</Notice>
      {byEmail && (
        <Form
          onSubmit={() => {
            if (!checkEmail()) return;
            if (passwordOn) {
              setError(null);
              setStage("password");
            } else withLink();
          }}
        >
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
          <Button
            type="submit"
            variant="primary"
            loading={busy === "link"}
            icon={passwordOn ? undefined : <MailIcon size={16} />}
          >
            {passwordOn ? "Continue" : "Email me a sign-in link"}
          </Button>
        </Form>
      )}

      {passkeyOn && (
        <>
          {byEmail && <Divider>or</Divider>}
          <Button
            variant={byEmail ? "secondary" : "primary"}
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

// ---------- Link sent ---------- //

/** After asking for a sign-in link: where it went, a way into the inbox, and a way to send it again. */
function LinkSentStep({
  email,
  onResend,
  onBack,
}: {
  email: string;
  onResend: () => Promise<void>;
  onBack: () => void;
}) {
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);

  const resend = async () => {
    setState("sending");
    setError(null);
    try {
      await onResend();
      setState("sent");
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : String(caught));
      setState("idle");
    }
  };

  return (
    <Step
      title="Check your email"
      lead={
        <>
          We sent a sign-in link to <strong>{email}</strong>. It works once and
          expires in 10 minutes. Open it on this device and you'll be signed in
          here.
        </>
      }
      art="mail"
    >
      <Notice>{error}</Notice>
      <div className="stack">
        <OpenInbox email={email} />
        <Button
          loading={state === "sending"}
          disabled={state === "sent"}
          onClick={() => void resend()}
        >
          {state === "sent" ? "Sent again" : "Send it again"}
        </Button>
      </div>
      <p className="fine">
        Can't find it? Look in your spam or promotions folder.
      </p>
      <p className="aside">
        Wrong address?{" "}
        <button type="button" className="link-button" onClick={onBack}>
          Use a different email
        </button>
      </p>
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
