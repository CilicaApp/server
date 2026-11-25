import { useState } from "react";
import { ApiError, requestPasswordReset, resetPassword } from "../api.ts";
import { ArrowLeftIcon } from "../icons.tsx";
import { navigate } from "../router.ts";
import {
  Button,
  Done,
  Field,
  Form,
  Notice,
  PageLink,
  PasswordField,
  passwordHint,
  Step,
} from "../ui.tsx";

/** What resetting a password does and doesn't touch (plan §5: signing in is not unlocking). */
const ENCRYPTION_NOTE =
  "Resetting your password doesn't change your notes' encryption. You'll still unlock them with one of your devices or your recovery key.";

// ---------- Forgot password ---------- //

/** Asks for a reset link. Says the same thing whether or not the account exists. */
export function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [emailError, setEmailError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);

  const submit = async () => {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setEmailError("Enter the email address you use for this server.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await requestPasswordReset(email.trim());
      setSent(true);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  if (sent) {
    return (
      <Step
        title="Check your email"
        lead={
          <>
            If there's an account for <strong>{email.trim()}</strong>, we sent
            it a link to choose a new password. The link expires in 1 hour.
          </>
        }
      >
        <Button
          variant="ghost"
          icon={<ArrowLeftIcon size={16} />}
          onClick={() => navigate("/signin")}
        >
          Back to sign in
        </Button>
      </Step>
    );
  }

  return (
    <Step
      title="Reset your password"
      lead="Enter your email and we'll send you a link to choose a new password."
    >
      <Notice>{error}</Notice>
      <Form onSubmit={() => void submit()}>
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
        <Button type="submit" variant="primary" loading={busy}>
          Email me a link
        </Button>
      </Form>
      <p className="fine">{ENCRYPTION_NOTE}</p>
      <p className="aside">
        Remembered it? <PageLink href="/signin">Sign in</PageLink>
      </p>
    </Step>
  );
}

// ---------- Reset password ---------- //

/**
 * Reads the token from the reset link once, then takes it out of the address bar so it doesn't
 * linger in history or get copied along with the URL.
 */
function takeToken(params: URLSearchParams): string | null {
  const token = params.get("token");
  if (token && location.search.includes("token=")) {
    history.replaceState(null, "", "/reset-password");
  }
  return token;
}

/** Choose a new password with the token from an emailed link. */
export function ResetPasswordPage({ params }: { params: URLSearchParams }) {
  const [token] = useState(() => takeToken(params));
  const [expired, setExpired] = useState(params.get("error") !== null);
  const linkBroken = !token || expired;

  const [password, setPassword] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  if (done) {
    return (
      <Done title="Password changed">
        <p className="lead">
          You've been signed out everywhere, including the Cilica app. Sign in
          again with your new password.
        </p>
        <Button
          variant="primary"
          onClick={() => navigate("/signin", { replace: true })}
        >
          Sign in
        </Button>
      </Done>
    );
  }

  if (linkBroken) {
    return (
      <Step
        title="This link has expired"
        lead="Reset links work once and expire after 1 hour. Ask for a new one and use it soon."
      >
        <Button
          variant="primary"
          onClick={() => navigate("/forgot-password", { replace: true })}
        >
          Send a new link
        </Button>
      </Step>
    );
  }

  const strength = passwordHint(password);

  const submit = async () => {
    if (!strength.ok) {
      setFieldError("Use at least 10 characters for your password.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await resetPassword(token, password);
      setDone(true);
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "INVALID_TOKEN")
        setExpired(true);
      setError(caught instanceof ApiError ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Step title="Choose a new password" lead={ENCRYPTION_NOTE}>
      <Notice>{error}</Notice>
      <Form onSubmit={() => void submit()}>
        <PasswordField
          label="New password"
          autoComplete="new-password"
          autoFocus
          value={password}
          onChange={(value) => {
            setPassword(value);
            setFieldError(null);
          }}
          error={fieldError}
          hint={<span data-ok={strength.ok || undefined}>{strength.text}</span>}
        />
        <Button type="submit" variant="primary" loading={busy}>
          Change password
        </Button>
      </Form>
    </Step>
  );
}
