import { useState } from "react";
import { ApiError, requestPasswordReset, resetPassword } from "../api.ts";
import { ArrowLeftIcon, LockIcon } from "../icons.tsx";
import { navigate } from "../router.ts";
import {
  Button,
  Done,
  Field,
  Form,
  NextCard,
  Notice,
  OpenInbox,
  PageLink,
  PasswordField,
  PasswordMeter,
  Step,
  usePasswordCheck,
  useServer,
} from "../ui.tsx";

/**
 * What resetting a password does and doesn't touch. A reset can't recover notes the old password
 * unlocked (the server never had it), so the server drops that unlock and a device that is already
 * set up makes a new one at the next password sign-in (crypto.md §20).
 */
function EncryptionNote() {
  return (
    <NextCard>
      <p className="with-icon">
        <LockIcon size={16} />
        <span>
          <strong>Your notes are safe.</strong> Sign in with your new password
          on a device that's already set up, and it unlocks your notes again
          everywhere. On a new device before then, use a passkey or your
          recovery key.
        </span>
      </p>
    </NextCard>
  );
}

// ---------- Asking for a link ---------- //

/**
 * Asks for a reset link and says it's on its way, the same whether or not the account exists.
 * Used on /forgot-password, and in place on /reset-password when the link there has expired.
 */
function RequestLink({
  title,
  lead,
  art,
}: {
  title: string;
  lead: string;
  art: "key" | "hourglass";
}) {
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
        key="sent"
        title="Check your email"
        lead={
          <>
            If there's an account for <strong>{email.trim()}</strong>, we sent
            it a link to choose a new password. The link expires in 1 hour.
          </>
        }
        art="mail"
      >
        <div className="stack">
          <OpenInbox email={email.trim()} />
          <Button
            variant="ghost"
            icon={<ArrowLeftIcon size={16} />}
            onClick={() => navigate("/signin")}
          >
            Back to sign in
          </Button>
        </div>
      </Step>
    );
  }

  return (
    <Step title={title} lead={lead} art={art}>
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
      <div className="form-after">
        <EncryptionNote />
      </div>
      <p className="aside">
        Remembered it? <PageLink href="/signin">Sign in</PageLink>
      </p>
    </Step>
  );
}

/** Asks for a reset link. Says the same thing whether or not the account exists. */
export function ForgotPasswordPage() {
  return (
    <RequestLink
      title="Reset your password"
      lead="Enter your email and we'll send you a link to choose a new password."
      art="key"
    />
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

/**
 * Choose a new password with the token from an emailed link; an expired link offers a new one in
 * place. An admin's invite (`welcome=1`) lands here too, to choose the first password.
 */
export function ResetPasswordPage({ params }: { params: URLSearchParams }) {
  const server = useServer();
  const [welcome] = useState(() => params.get("welcome") === "1");
  const [token] = useState(() => takeToken(params));
  const [expired, setExpired] = useState(params.get("error") !== null);
  const linkBroken = !token || expired;

  const [password, setPassword] = useState("");
  const strength = usePasswordCheck(password);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  if (done && welcome) {
    return (
      <Done
        title="You're all set"
        lead="Sign in with your email and the password you just chose, here or in the Cilica app."
      >
        <Button
          variant="primary"
          onClick={() => navigate("/signin", { replace: true })}
        >
          Sign in
        </Button>
      </Done>
    );
  }

  if (done) {
    return (
      <Done
        title="Password changed"
        lead="You've been signed out everywhere, including the Cilica app. Sign in again with your new password."
      >
        <EncryptionNote />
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
      <RequestLink
        title="This link has expired"
        lead={
          welcome
            ? "Invite links work once and expire after 7 days. Send yourself a new one to choose your password."
            : "Reset links work once and expire after 1 hour. Send yourself a new one and use it soon."
        }
        art="hourglass"
      />
    );
  }

  const submit = async () => {
    if (!strength.ok) {
      setFieldError(strength.text);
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
    <Step
      title={welcome ? "Choose a password" : "Choose a new password"}
      lead={
        welcome
          ? `Welcome to ${server.name}. Choose a password to finish setting up your account.`
          : "Changing it signs you out everywhere, so you'll sign in again with the new one."
      }
      art="lock"
    >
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
          hint={<PasswordMeter check={strength} />}
        />
        <Button type="submit" variant="primary" loading={busy}>
          {welcome ? "Set password" : "Change password"}
        </Button>
      </Form>
      {!welcome && (
        <div className="form-after">
          <EncryptionNote />
        </div>
      )}
    </Step>
  );
}
