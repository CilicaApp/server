import { useEffect, useState } from "react";
import {
  answerDesktopSignIn,
  ApiError,
  type DesktopSignInRequest,
  getSession,
  type SessionUser,
  signOut,
} from "../api.ts";
import { LockIcon } from "../icons.tsx";
import { withNext } from "../../paths.ts";
import { navigate } from "../router.ts";
import { Art } from "../art.tsx";
import { Button, Done, Loading, NextCard, Notice, Step } from "../ui.tsx";

/** Where the person is in answering a desktop sign-in. */
type Stage =
  | { kind: "loading" }
  | { kind: "review" }
  | { kind: "incomplete" }
  | { kind: "allowed" }
  | { kind: "denied" }
  | { kind: "done"; result: Result };

/**
 * How the sign-in ended, as the app reports it when it sends the browser back here
 * (`?result=…`) once it has finished: signed in, cancelled in the browser, failed in the app, or a
 * stale link that belonged to an earlier sign-in.
 */
type Result = "signed-in" | "cancelled" | "failed" | "ended";

/** The result in the address, when the app sent the browser back with one. */
function readResult(params: URLSearchParams): Result | null {
  const value = params.get("result");
  return value === "signed-in" ||
    value === "cancelled" ||
    value === "failed" ||
    value === "ended"
    ? value
    : null;
}

/** The longest device name shown. The app sends the computer's name; anything longer is cut. */
const MAX_DEVICE_NAME = 60;

/** The request in the link, or `null` when a part is missing. The server checks each part. */
function readRequest(params: URLSearchParams): DesktopSignInRequest | null {
  const request = {
    client_id: params.get("client_id") ?? "",
    redirect_uri: params.get("redirect_uri") ?? "",
    code_challenge: params.get("code_challenge") ?? "",
    code_challenge_method: params.get("code_challenge_method") ?? "",
    state: params.get("state") ?? "",
  };
  return Object.values(request).every((value) => value !== "") ? request : null;
}

/**
 * Answers a sign-in started in the Cilica desktop app by redirect. The app opens
 * `/desktop-sign-in?…` while listening on its loopback address; the person signs in if needed and
 * allows it, and the browser goes back to the app with a one-use code. No code to compare: the
 * code only ever goes to the computer the page is open on. Once the app has finished, it sends the
 * browser back here with `?result=…`, so the last screen looks like the rest of signing in.
 */
export function DesktopSignInPage({ params }: { params: URLSearchParams }) {
  const result = readResult(params);
  const request = readRequest(params);
  const deviceName = (params.get("device_name") ?? "")
    .trim()
    .slice(0, MAX_DEVICE_NAME);
  const here = `/desktop-sign-in?${params}`;
  const [user, setUser] = useState<SessionUser | null>(null);
  const [stage, setStage] = useState<Stage>(
    result ? { kind: "done", result } : { kind: "loading" },
  );
  const [busy, setBusy] = useState<"allow" | "deny" | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Sign in first (coming back here afterwards)
  useEffect(() => {
    if (result) return;
    if (!request) {
      setStage({ kind: "incomplete" });
      return;
    }
    getSession()
      .then((person) => {
        if (!person)
          return navigate(withNext("/signin", here), { replace: true });
        setUser(person);
        setStage({ kind: "review" });
      })
      .catch((caught) => {
        setError(caught instanceof ApiError ? caught.message : String(caught));
        setStage({ kind: "review" });
      });
    // The link doesn't change while the page is open, so this runs once
  }, []);

  /** Sends the answer, then the browser back to the app. */
  const answer = async (choice: "allow" | "deny") => {
    if (!request) return;
    setBusy(choice);
    setError(null);
    try {
      const redirect = await answerDesktopSignIn(request, choice);
      setStage({ kind: choice === "allow" ? "allowed" : "denied" });
      window.location.assign(redirect);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const switchAccount = async () => {
    await signOut().catch(() => undefined);
    navigate(withNext("/signin", here), { replace: true });
  };

  // ---------- Stages ---------- //

  switch (stage.kind) {
    case "loading":
      return <Loading />;
    case "incomplete":
      return (
        <Step
          title="This sign-in link is incomplete"
          lead="Start signing in again from the Cilica app."
          art="laptopX"
        />
      );
    case "allowed":
      return (
        <Step
          title="Finishing signing in"
          lead="Handing over to the Cilica app on this computer…"
          art="laptop"
        />
      );
    case "denied":
      return <Finished result="cancelled" />;
    case "done":
      return <Finished result={stage.result} />;
    case "review":
      break;
  }

  return (
    <>
      <Step
        title={
          deviceName
            ? `Sign in to Cilica on ${deviceName}?`
            : "Sign in to Cilica on this computer?"
        }
        lead="The Cilica app on this computer is asking to sign in."
      >
        <div className="card">
          <div className="request">
            <Art name="laptop" size="sm" />
            <div>
              <div className="request-what">
                {deviceName || "The Cilica app on this computer"}
              </div>
              <div className="request-when">
                Asking to sign in{user ? ` as ${user.email}` : ""}
              </div>
            </div>
          </div>
        </div>
        <NextCard>
          <p className="with-icon">
            <LockIcon size={16} />
            <span>
              Allowing gives the app on this computer access to your account.
              Your notes stay locked until you unlock them there with another
              device, a passkey or your recovery key.
            </span>
          </p>
        </NextCard>
        <Notice>{error}</Notice>
        <div className="actions">
          <Button
            variant="secondary"
            loading={busy === "deny"}
            disabled={busy !== null}
            onClick={() => void answer("deny")}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={busy === "allow"}
            disabled={busy !== null}
            onClick={() => void answer("allow")}
          >
            Allow
          </Button>
        </div>
      </Step>
      {user && (
        <p className="aside account-line">
          Signed in as <strong>{user.email}</strong>.{" "}
          <button
            type="button"
            className="link-button"
            onClick={() => void switchAccount()}
          >
            Use another account
          </button>
        </p>
      )}
    </>
  );
}

/** The last screen, once the app has said how the sign-in ended. */
function Finished({ result }: { result: Result }) {
  switch (result) {
    case "signed-in":
      return (
        <Done
          title="You're signed in"
          lead="Cilica on this computer is signed in. You can close this tab and go back to the app."
          art="laptopCheck"
        >
          <NextCard>
            <p>
              <strong>Back in the app,</strong> unlock your notes with another
              device you're signed in on, a passkey or your recovery key. Until
              then they stay locked on this computer.
            </p>
          </NextCard>
        </Done>
      );
    case "cancelled":
      return (
        <Step
          title="Sign-in cancelled"
          lead="Cilica on this computer won't be signed in. You can close this tab."
          art="laptopX"
        >
          <NextCard>
            <p>
              <strong>Meant to sign in?</strong> Start again from the Cilica
              app.
            </p>
          </NextCard>
        </Step>
      );
    case "failed":
      return (
        <Step
          title="Couldn't finish signing in"
          lead="Go back to the Cilica app to see what went wrong, then try again from there."
          art="laptopX"
        />
      );
    case "ended":
      return (
        <Step
          title="This sign-in has ended"
          lead="It was replaced or cancelled in the app. Start signing in again from the Cilica app."
          art="laptopX"
        />
      );
  }
}
