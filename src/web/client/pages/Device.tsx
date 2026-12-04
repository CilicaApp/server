import { useCallback, useEffect, useState } from "react";
import {
  answerDeviceCode,
  ApiError,
  claimDeviceCode,
  type DeviceRequest,
  getSession,
  type SessionUser,
  signOut,
} from "../api.ts";
import { LockIcon } from "../icons.tsx";
import { withNext } from "../../paths.ts";
import { navigate } from "../router.ts";
import { Art } from "../art.tsx";
import {
  Button,
  CodeInput,
  Done,
  Form,
  Loading,
  NextCard,
  Notice,
  Step,
} from "../ui.tsx";

/** Where the person is in approving a desktop sign-in. */
type Stage =
  | { kind: "loading" }
  | { kind: "enter"; error?: string; code?: string }
  | { kind: "review"; request: DeviceRequest }
  | { kind: "approved" }
  | { kind: "denied" };

/** Codes are letters and digits; people may type them with or without the dash, in any case. */
function normalize(code: string): string {
  return code.replace(/[^a-z0-9]/gi, "").toUpperCase();
}

/** Shows a code the way the app does: `ABCD-EFGH`. */
function format(code: string): string {
  const clean = normalize(code);
  return clean.length > 4 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}

/**
 * Approves a sign-in started in the Cilica desktop app (device authorization). The app opens
 * `/device?user_code=…`; the person signs in if needed, checks the code matches the one in the
 * app, and approves or denies it.
 */
export function DevicePage({ params }: { params: URLSearchParams }) {
  const codeInUrl = normalize(params.get("user_code") ?? "");
  const [user, setUser] = useState<SessionUser | null>(null);
  const [stage, setStage] = useState<Stage>({ kind: "loading" });

  /** Looks the code up, which also claims it for the signed-in person. */
  const review = useCallback(async (code: string) => {
    setStage({ kind: "loading" });
    try {
      const request = await claimDeviceCode(code);
      if (!request.ownedBySignedInPerson) {
        setStage({
          kind: "enter",
          error:
            "That code is already being used by another account. Start signing in again from the Cilica app to get a new code.",
        });
      } else if (request.status === "approved") {
        setStage({ kind: "approved" });
      } else if (request.status === "denied") {
        setStage({ kind: "denied" });
      } else {
        setStage({ kind: "review", request });
      }
    } catch (caught) {
      setStage({
        kind: "enter",
        error: caught instanceof ApiError ? caught.message : String(caught),
        code,
      });
    }
  }, []);

  // Sign in first (coming back here afterwards), then look up the code from the link
  useEffect(() => {
    const here = codeInUrl
      ? `/device?${new URLSearchParams({ user_code: codeInUrl })}`
      : "/device";
    getSession()
      .then((person) => {
        if (!person)
          return navigate(withNext("/signin", here), { replace: true });
        setUser(person);
        if (codeInUrl) void review(codeInUrl);
        else setStage({ kind: "enter" });
      })
      .catch((caught) =>
        setStage({
          kind: "enter",
          error: caught instanceof ApiError ? caught.message : String(caught),
        }),
      );
  }, [codeInUrl, review]);

  const switchAccount = async () => {
    await signOut().catch(() => undefined);
    const here = codeInUrl
      ? `/device?${new URLSearchParams({ user_code: codeInUrl })}`
      : "/device";
    navigate(withNext("/signin", here), { replace: true });
  };

  // ---------- Stages ---------- //

  let content;
  switch (stage.kind) {
    case "loading":
      return <Loading />;
    case "enter":
      content = (
        <EnterCode
          error={stage.error}
          initial={stage.code}
          onSubmit={(code) => void review(code)}
        />
      );
      break;
    case "review":
      content = (
        <Review
          request={stage.request}
          email={user?.email}
          onAnswered={(answer) =>
            setStage({ kind: answer === "approve" ? "approved" : "denied" })
          }
        />
      );
      break;
    case "approved":
      return (
        <Done
          title="Your computer is signed in"
          lead="You can close this tab and go back to Cilica."
          art="laptopCheck"
        >
          <NextCard>
            <p>
              <strong>Back in the app,</strong> unlock your notes with another
              device you're signed in on, or with your recovery key. Until then
              they stay locked on that computer.
            </p>
          </NextCard>
        </Done>
      );
    case "denied":
      return (
        <Step
          title="Sign-in denied"
          lead="Cilica on that computer won't be signed in, and its code no longer works."
          art="laptopX"
        >
          <NextCard>
            <p>
              <strong>Didn't start this?</strong> You don't need to do anything
              else.
            </p>
            <p>
              <strong>Meant to approve it?</strong> Start signing in again from
              the Cilica app to get a new code.
            </p>
          </NextCard>
        </Step>
      );
  }

  return (
    <>
      {content}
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

/** Typing the code by hand, when the link didn't carry it or it was wrong. */
function EnterCode({
  error,
  initial = "",
  onSubmit,
}: {
  error?: string;
  initial?: string;
  onSubmit: (code: string) => void;
}) {
  const [code, setCode] = useState(() => normalize(initial).slice(0, 8));
  const [fieldError, setFieldError] = useState<string | null>(null);

  const submit = () => {
    if (normalize(code).length < 8) {
      setFieldError("Enter all 8 letters and numbers shown in the Cilica app.");
      return;
    }
    onSubmit(normalize(code));
  };

  return (
    <Step
      title="Sign in to Cilica on your computer"
      lead="Type the eight-character code the Cilica app is showing."
      art="laptop"
    >
      <Notice>{error}</Notice>
      <Form onSubmit={submit}>
        <CodeInput
          label="Code from the Cilica app"
          length={8}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          autoFocus
          value={code}
          hint="Letters and numbers only. Capitals don't matter."
          onChange={(value) => {
            setCode(normalize(value).slice(0, 8));
            setFieldError(null);
          }}
          error={fieldError}
        />
        <Button type="submit" variant="primary">
          Continue
        </Button>
      </Form>
    </Step>
  );
}

/** The decision itself, with the code large enough to compare at a glance. */
function Review({
  request,
  email,
  onAnswered,
}: {
  request: DeviceRequest;
  /** Who's approving, to say whose account the computer joins. */
  email?: string;
  onAnswered: (answer: "approve" | "deny") => void;
}) {
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const answer = async (choice: "approve" | "deny") => {
    setBusy(choice);
    setError(null);
    try {
      await answerDeviceCode(request.userCode, choice);
      onAnswered(choice);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Step
      title="Sign in to Cilica on this computer?"
      lead="Check that this code matches the one in the Cilica app."
    >
      <div className="card">
        <div className="request">
          <Art name="laptop" size="sm" />
          <div>
            <div className="request-what">The Cilica app on a computer</div>
            <div className="request-when">
              Asking to sign in{email ? ` as ${email}` : ""}
            </div>
          </div>
        </div>
        <p
          className="user-code"
          aria-label={`Code: ${format(request.userCode).split("").join(" ")}`}
        >
          {format(request.userCode)}
        </p>
      </div>
      <NextCard>
        <p className="with-icon">
          <LockIcon size={16} />
          <span>
            Only approve if you just started signing in yourself. Approving
            gives that computer access to your account. Your notes stay locked
            until you unlock them there with your password, a passkey or your
            recovery key.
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
          Deny
        </Button>
        <Button
          variant="primary"
          loading={busy === "approve"}
          disabled={busy !== null}
          onClick={() => void answer("approve")}
        >
          Approve
        </Button>
      </div>
    </Step>
  );
}
