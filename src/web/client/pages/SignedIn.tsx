import { useEffect, useState } from "react";
import { getSession } from "../api.ts";
import { safeNextPath, withNext } from "../../paths.ts";
import { navigate } from "../router.ts";
import {
  Button,
  COUNTDOWN_MS,
  Countdown,
  Done,
  Loading,
  Step,
} from "../ui.tsx";

/**
 * Where email confirmation links land once the server has checked them. Confirming doesn't sign
 * anyone in, so it says the address is confirmed and offers sign-in, carrying `next` on (such as
 * approving the desktop app). Someone already signed in in this browser moves on by themselves
 * after a short countdown. A link that didn't work says so and leads to sign-in, which offers a
 * fresh confirmation link for an unconfirmed address.
 */
export function SignedInPage({ params }: { params: URLSearchParams }) {
  const next = safeNextPath(params.get("next"));
  const linkFailed = params.get("error") !== null;
  const [signedIn, setSignedIn] = useState<boolean | undefined>(undefined);

  // Whether this browser already has a session
  useEffect(() => {
    if (linkFailed) return;
    getSession()
      .then((user) => setSignedIn(user !== null))
      .catch(() => setSignedIn(false));
  }, [linkFailed]);

  // Then on to where the person was going
  useEffect(() => {
    if (!signedIn) return;
    const timer = setTimeout(
      () => navigate(next ?? "/", { replace: true }),
      COUNTDOWN_MS,
    );
    return () => clearTimeout(timer);
  }, [signedIn, next]);

  const signIn = () => navigate(withNext("/signin", next), { replace: true });

  // A link that expired or was already used
  if (linkFailed) {
    return (
      <Step
        title="That link didn't work"
        lead="It has expired or was already used. Links in our emails work once, for a short time. Sign in, and we'll send a new one if your address still needs confirming."
        art="hourglass"
      >
        <Button variant="primary" onClick={signIn}>
          Sign in
        </Button>
      </Step>
    );
  }

  if (signedIn === undefined) return <Loading />;

  // Confirmed, and signed in already
  if (signedIn) {
    return (
      <Done title="Email confirmed">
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

  // Confirmed; signing in comes next
  return (
    <Done
      title="Email confirmed"
      lead="Your account is ready. Sign in with your email and password, here or in the Cilica app."
    >
      <Button variant="primary" onClick={signIn}>
        Sign in
      </Button>
    </Done>
  );
}
