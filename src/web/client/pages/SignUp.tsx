import { useState } from "react";
import { ApiError, resendConfirmation, signUp } from "../api.ts";
import { MailIcon } from "../icons.tsx";
import { safeNextPath, withNext } from "../../paths.ts";
import {
  Button,
  Field,
  Form,
  NextCard,
  Notice,
  OpenInbox,
  PageLink,
  PasswordField,
  PasswordMeter,
  passwordHint,
  Rail,
  Step,
  useServer,
} from "../ui.tsx";

/** What a server says when it isn't taking sign-ups from this page. */
const CLOSED: Record<string, string> = {
  invite:
    "This server is invite only. Ask its admin to create an account for you, then use the sign-in link in the email you get.",
  closed: "This server isn't taking new accounts.",
};

/** Create an account, then confirm the email address. */
export function SignUpPage({ params }: { params: URLSearchParams }) {
  const server = useServer();
  const next = safeNextPath(params.get("next"));

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [errors, setErrors] = useState<{
    name?: string;
    email?: string;
    password?: string;
  }>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);

  const callbackURL = withNext("/signed-in", next);

  // Servers that only take invited people say so instead of showing a form that can't work
  const closed = CLOSED[server.signUp];
  if (closed) {
    return (
      <Step title="You need an invite" lead={closed} art="ticket">
        {server.signUp === "invite" && (
          <NextCard>
            <p>
              <strong>Already invited?</strong> Open the link in your invite
              email. It signs you up with the address it was sent to.
            </p>
          </NextCard>
        )}
        <p className="aside">
          Already have an account?{" "}
          <PageLink href={withNext("/signin", next)}>Sign in</PageLink>
        </p>
      </Step>
    );
  }

  if (sent)
    return <CheckEmail email={email.trim()} callbackURL={callbackURL} />;

  const strength = passwordHint(password);

  const submit = async () => {
    // Check what can be checked here, all at once
    const found: typeof errors = {};
    if (!name.trim())
      found.name = "Enter your name, as you'd like people to see it.";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      found.email =
        "Enter your email address. You'll confirm it in the next step.";
    }
    if (!strength.ok)
      found.password = "Use at least 10 characters for your password.";
    setErrors(found);
    if (Object.keys(found).length > 0) return;

    setBusy(true);
    setError(null);
    try {
      await signUp({
        name: name.trim(),
        email: email.trim(),
        password,
        callbackURL,
      });
      setSent(true);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Step
      title={`Create your ${server.name} account`}
      above={<Rail at={0} />}
      art="person"
      lead={
        server.signUp === "domains"
          ? "This server takes people with certain email addresses, so use your work or school email."
          : undefined
      }
    >
      <Notice>{error}</Notice>
      <Form onSubmit={() => void submit()}>
        <Field
          label="Name"
          autoComplete="name"
          autoFocus
          value={name}
          onChange={setName}
          error={errors.name}
        />
        <Field
          label="Email"
          type="email"
          autoComplete="email"
          autoCapitalize="off"
          spellCheck={false}
          value={email}
          onChange={setEmail}
          error={errors.email}
        />
        <PasswordField
          label="Password"
          autoComplete="new-password"
          value={password}
          onChange={setPassword}
          error={errors.password}
          hint={<PasswordMeter password={password} />}
        />
        <p className="fine">
          This password signs you in. Your notes are locked separately, with
          keys that stay on your devices.
        </p>
        <Button type="submit" variant="primary" loading={busy}>
          Create account
        </Button>
      </Form>
      <p className="aside">
        Already have an account?{" "}
        <PageLink href={withNext("/signin", next)}>Sign in</PageLink>
      </p>
    </Step>
  );
}

/** After signing up: open the emailed link to confirm the address. */
function CheckEmail({
  email,
  callbackURL,
}: {
  email: string;
  callbackURL: string;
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
      title="Confirm your email"
      lead={
        <>
          We sent a link to <strong>{email}</strong>. Open it to confirm your
          address and finish setting up your account. It expires in 24 hours.
        </>
      }
      above={<Rail at={1} />}
      art="mail"
    >
      <Notice>{error}</Notice>
      <NextCard>
        <p>
          <strong>Next:</strong> the link signs you in and takes you on to your
          notes, in the browser or in the Cilica app.
        </p>
      </NextCard>
      <div className="stack">
        <OpenInbox email={email} />
        <Button
          loading={state === "sending"}
          disabled={state === "sent"}
          icon={<MailIcon size={16} />}
          onClick={() => void resend()}
        >
          {state === "sent" ? "Sent again" : "Didn't get it? Send it again"}
        </Button>
      </div>
      <p className="fine">
        Can't find it? Look in your spam or promotions folder.
      </p>
    </Step>
  );
}
