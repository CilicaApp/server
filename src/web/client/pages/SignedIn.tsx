import { useEffect, useState } from "react";
import { ApiError, getSession, sendSignInLink } from "../api.ts";
import { MailIcon } from "../icons.tsx";
import { safeNextPath, withNext } from "../../paths.ts";
import { navigate } from "../router.ts";
import {
  Button,
  COUNTDOWN_MS,
  Countdown,
  Done,
  Field,
  Form,
  Loading,
  Notice,
  OpenInbox,
  PageLink,
  Step,
  useServer,
} from "../ui.tsx";

/**
 * Where emailed links land once the server has checked them: sign-in links, and email
 * confirmations (which sign the person in). It says the link worked and moves on by itself after a
 * short countdown, to `next` when there is one (such as approving the desktop app), otherwise to
 * the server's root, which picks the web editor or the desktop app. A link that didn't work says
 * so and offers a fresh one on the spot.
 */
export function SignedInPage({ params }: { params: URLSearchParams }) {
  const next = safeNextPath(params.get("next"));
  const linkFailed = params.get("error") !== null;
  const [signedIn, setSignedIn] = useState<boolean | undefined>(undefined);

  // Whether the link signed this browser in
  useEffect(() => {
    if (linkFailed) return;
    getSession()
      .then((user) => setSignedIn(user !== null))
      .catch(() => setSignedIn(false));
  }, [linkFailed]);

  // Then on to where the person was going; without a session, signing in comes first
  useEffect(() => {
    if (signedIn === false) {
      navigate(withNext("/signin", next), { replace: true });
      return;
    }
    if (!signedIn) return;
    const timer = setTimeout(
      () => navigate(next ?? "/", { replace: true }),
      COUNTDOWN_MS,
    );
    return () => clearTimeout(timer);
  }, [signedIn, next]);

  if (linkFailed) return <LinkFailed next={next} />;
  if (!signedIn) return <Loading />;
  return (
    <Done title="You're signed in">
      <Countdown>Taking you on in a moment</Countdown>
      <Button
        variant="primary"
        className="after-countdown"
        onClick={() => navigate(next ?? "/", { replace: true })}
      >
        Continue now
      </Button>
    </Done>
  );
}

/** A link that expired or was already used, with a new sign-in link a click away. */
function LinkFailed({ next }: { next: string | null }) {
  const server = useServer();
  const [email, setEmail] = useState("");
  const [emailError, setEmailError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);

  const send = async () => {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setEmailError("Enter the email address you use for this server.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await sendSignInLink(
        email.trim(),
        withNext("/signed-in", next),
        withNext("/signin", next),
      );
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
            We sent a new sign-in link to <strong>{email.trim()}</strong>. It
            works once and expires in 10 minutes.
          </>
        }
        art="mail"
      >
        <div className="stack">
          <OpenInbox email={email.trim()} />
        </div>
      </Step>
    );
  }

  // Without emailed sign-in links, signing in is the way to a new one
  if (!server.signIn.magicLink) {
    return (
      <Step
        title="That link didn't work"
        lead="It has expired or was already used. Links in our emails work once, for a short time. Sign in to get a new one."
        art="hourglass"
      >
        <Button
          variant="primary"
          onClick={() => navigate(withNext("/signin", next), { replace: true })}
        >
          Sign in
        </Button>
      </Step>
    );
  }

  return (
    <Step
      title="That link has run out"
      lead="Links in our emails work once, for a short time. This one has expired or was already used. We can send you a fresh one."
      art="hourglass"
    >
      <Notice>{error}</Notice>
      <Form onSubmit={() => void send()}>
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
          loading={busy}
          icon={<MailIcon size={16} />}
        >
          Send a new link
        </Button>
      </Form>
      {server.signIn.password && (
        <p className="aside">
          Or{" "}
          <PageLink href={withNext("/signin", next)}>
            sign in with your password
          </PageLink>
          .
        </p>
      )}
    </Step>
  );
}
