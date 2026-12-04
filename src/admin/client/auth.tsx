/**
 * The pages outside the shell: sign-in, strong sign-in setup and first-run setup. They sit on the
 * window ground with the Ridgeline at the foot, in a 400px card.
 */
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { encode } from "uqr";
import {
  addPasskey,
  api,
  completeSetup,
  confirmTwoFactor,
  getCapabilities,
  type Me,
  messageOf,
  setupNeeded,
  signInWithPasskey,
  signInWithPassword,
  signOut,
  startTwoFactor,
  verifyBackupCode,
  verifyTotp,
} from "./api.ts";
import {
  Button,
  Check,
  CopyButton,
  FieldGroup,
  TextField,
} from "./ui/controls.tsx";
import { Icon, Mark } from "./ui/icons.tsx";
import {
  checkPassword,
  DEFAULT_RULES,
  type PasswordRules,
} from "../../web/client/password-rules.ts";

// ---------- Frame ---------- //

/** The card on the window ground, with the three ridges drawn quietly at the foot. */
export function AuthFrame({
  brand,
  children,
}: {
  brand: ReactNode;
  children: ReactNode;
}) {
  return (
    <main className="auth">
      <svg
        className="ridges"
        viewBox="0 0 600 180"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        <path
          className="r1"
          d="M0 120 L80 92 L160 110 L250 78 L340 104 L430 82 L520 100 L600 86 V180 H0Z"
        />
        <path
          className="r2"
          d="M0 146 L100 122 L190 138 L280 116 L380 136 L470 118 L600 132 V180 H0Z"
        />
        <path
          className="r3"
          d="M0 170 L120 152 L220 164 L330 148 L440 162 L540 150 L600 158 V180 H0Z"
        />
      </svg>
      <div className="card-auth">
        <div className="brand">
          <Mark />
          {brand}
        </div>
        {children}
      </div>
    </main>
  );
}

/** An inline error under a form. */
function FormError({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p className="help help-error form-error" role="alert">
      <Icon name="alert" />
      {message}
    </p>
  );
}

// ---------- Sign-in ---------- //

/**
 * Sign in to manage this server: a passkey first, then email, password and always a second
 * factor. Errors never reveal whether an email has an account.
 */
export function SignInPage({
  serverName,
  notice,
  onSignedIn,
}: {
  serverName: string;
  notice: string | null;
  onSignedIn(): void;
}) {
  const [step, setStep] = useState<"start" | "password" | "code">("start");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [backup, setBackup] = useState(false);
  const [busy, setBusy] = useState<"passkey" | "form" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [needsSetup, setNeedsSetup] = useState(false);

  useEffect(() => {
    setupNeeded().then(setNeedsSetup, () => undefined);
  }, []);

  const attempt = async (
    which: "passkey" | "form",
    run: () => Promise<void>,
  ) => {
    setBusy(which);
    setError(null);
    try {
      await run();
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setBusy(null);
    }
  };

  const passkey = () =>
    attempt("passkey", async () => {
      await signInWithPasskey();
      onSignedIn();
    });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (step === "start") {
      setStep("password");
      return;
    }
    void attempt("form", async () => {
      if (step === "password") {
        const result = await signInWithPassword(email.trim(), password);
        if (result === "two-factor") setStep("code");
        else onSignedIn();
      } else {
        if (backup) await verifyBackupCode(code.trim());
        else await verifyTotp(code.trim(), false);
        onSignedIn();
      }
    });
  };

  return (
    <AuthFrame
      brand={
        <>
          {serverName} <span>admin</span>
        </>
      }
    >
      <h1>Sign in to manage this server</h1>
      {notice && (
        <div className="alert a-info" role="status">
          <Icon name="info" />
          <div className="d">{notice}</div>
          <span />
        </div>
      )}
      {needsSetup && (
        <div className="alert a-info">
          <Icon name="info" />
          <div>
            <div className="t">This server has no owner yet</div>
            <div className="d">
              Open the setup link the server printed in its log, or run{" "}
              <code className="code-inline">cilica-server setup-code</code> for
              a new one.
            </div>
          </div>
          <span />
        </div>
      )}
      {step === "start" && (
        <>
          <Button
            kind="primary"
            size="lg"
            block
            icon="passkey"
            busy={busy === "passkey"}
            busyLabel="Waiting for your passkey"
            onClick={passkey}
          >
            Sign in with a passkey
          </Button>
          <div className="or">or</div>
        </>
      )}
      <form className="stack" onSubmit={submit} noValidate>
        {step !== "code" && (
          <FieldGroup label="Email">
            {({ id }) => (
              <TextField
                id={id}
                type="email"
                placeholder="you@example.com"
                autoComplete="username"
                value={email}
                readOnly={step === "password"}
                onChange={(event) => setEmail(event.target.value)}
              />
            )}
          </FieldGroup>
        )}
        {step === "password" && (
          <FieldGroup label="Password">
            {({ id }) => (
              <TextField
                id={id}
                type="password"
                autoComplete="current-password"
                autoFocus
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            )}
          </FieldGroup>
        )}
        {step === "code" && (
          <FieldGroup
            label={backup ? "Backup code" : "Code from your authenticator app"}
            help={
              backup
                ? "Each backup code works once."
                : "Open your authenticator app and enter the 6-digit code for Cilica."
            }
          >
            {({ id, describedBy }) => (
              <TextField
                id={id}
                mono
                autoFocus
                autoComplete="one-time-code"
                inputMode={backup ? "text" : "numeric"}
                aria-describedby={describedBy}
                value={code}
                onChange={(event) => setCode(event.target.value)}
              />
            )}
          </FieldGroup>
        )}
        <FormError message={error} />
        <Button
          type="submit"
          kind={step === "start" ? "secondary" : "primary"}
          size="lg"
          block
          busy={busy === "form"}
          busyLabel="Signing in"
          disabled={
            step === "start"
              ? !email.includes("@")
              : step === "password"
                ? !password
                : !code.trim()
          }
        >
          {step === "start"
            ? "Continue with email"
            : step === "password"
              ? "Continue"
              : "Sign in"}
        </Button>
        {step === "code" && (
          <button
            type="button"
            className="linkbtn"
            onClick={() => {
              setBackup(!backup);
              setCode("");
            }}
          >
            {backup
              ? "Use your authenticator app instead"
              : "Use a backup code instead"}
          </button>
        )}
        {step !== "start" && (
          <button
            type="button"
            className="linkbtn"
            onClick={() => {
              setStep("start");
              setPassword("");
              setCode("");
              setError(null);
            }}
          >
            Start again
          </button>
        )}
      </form>
      <p className="fineprint">
        <Icon name="shield-check" />
        Dashboard sign-ins last 12 hours. Email sign-in always asks for a second
        factor.
      </p>
    </AuthFrame>
  );
}

// ---------- Strong sign-in setup ---------- //

/**
 * Adds a passkey or an authenticator app, which the admin API requires before anything else.
 * Used after sign-in for an admin without either, and as step 3 of first-run setup.
 */
export function StrongSignInSetup({
  me,
  onDone,
  heading = "Add a passkey or two-factor",
}: {
  me: Me;
  onDone(): void;
  heading?: string;
}) {
  const [mode, setMode] = useState<"passkey" | "totp">("passkey");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [enrolment, setEnrolment] = useState<{
    totpURI: string;
    backupCodes: string[];
  } | null>(null);
  const [code, setCode] = useState("");
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  const [stored, setStored] = useState(false);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setBusy(false);
    }
  };

  // Backup codes are shown once, like a new key
  if (backupCodes)
    return (
      <>
        <h1>Store your backup codes</h1>
        <p>
          If you lose your authenticator app, each of these codes signs you in
          once. This is the only time they're shown.
        </p>
        <div className="keybox">
          <code className="codes">{backupCodes.join("\n")}</code>
          <CopyButton text={backupCodes.join("\n")} />
        </div>
        <div className="setrow setrow-top">
          <div className="t" id="codes-stored">
            I've stored these codes somewhere safe
          </div>
          <Check
            checked={stored}
            labelledBy="codes-stored"
            onChange={setStored}
          />
        </div>
        <Button
          kind="primary"
          size="lg"
          block
          disabled={!stored}
          onClick={onDone}
        >
          Continue
        </Button>
      </>
    );

  return (
    <>
      <h1>{mode === "passkey" ? heading : "Set up an authenticator app"}</h1>
      <p>
        Admins sign in with a passkey or two-factor. A passkey is quicker and
        can't be phished.
      </p>
      {mode === "passkey" ? (
        <>
          <div className="stepup">
            <Icon name="passkey" />
            <div>
              <div className="t">
                Use Touch ID, a security key or your phone
              </div>
              <div className="d">
                Your browser asks where to save the passkey for {me.email}.
              </div>
            </div>
          </div>
          <FormError message={error} />
          <Button
            kind="primary"
            size="lg"
            block
            icon="passkey"
            busy={busy}
            busyLabel="Waiting for your passkey"
            onClick={() =>
              run(async () => {
                await addPasskey("Cilica admin");
                onDone();
              })
            }
          >
            Add a passkey
          </Button>
          {me.signIn.password ? (
            <button
              type="button"
              className="linkbtn"
              onClick={() => {
                setMode("totp");
                setError(null);
              }}
            >
              Use an authenticator app instead
            </button>
          ) : (
            <p className="fineprint">
              <Icon name="info" />
              An authenticator app needs a password on your account, and this
              one has none, so add a passkey.
            </p>
          )}
        </>
      ) : !enrolment ? (
        <form
          className="stack"
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () =>
              setEnrolment(await startTwoFactor(me.email, password)),
            );
          }}
        >
          <FieldGroup
            label="Your password"
            help="Confirms it's you before two-factor is turned on."
          >
            {({ id, describedBy }) => (
              <TextField
                id={id}
                type="password"
                autoFocus
                autoComplete="current-password"
                aria-describedby={describedBy}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            )}
          </FieldGroup>
          <FormError message={error} />
          <Button
            type="submit"
            kind="primary"
            size="lg"
            block
            busy={busy}
            busyLabel="Checking"
            disabled={!password}
          >
            Continue
          </Button>
          <button
            type="button"
            className="linkbtn"
            onClick={() => {
              setMode("passkey");
              setError(null);
            }}
          >
            Add a passkey instead
          </button>
        </form>
      ) : (
        <form
          className="stack"
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              await confirmTwoFactor(code.trim());
              setBackupCodes(enrolment.backupCodes);
            });
          }}
        >
          <p>
            Scan this with your authenticator app, then enter the code it shows.
          </p>
          <QrCode text={enrolment.totpURI} />
          <details className="chart-table">
            <summary>Can't scan it? Enter the key by hand</summary>
            <div className="keybox">
              <code>
                {new URL(enrolment.totpURI).searchParams.get("secret")}
              </code>
              <CopyButton
                text={
                  new URL(enrolment.totpURI).searchParams.get("secret") ?? ""
                }
              />
            </div>
          </details>
          <FieldGroup label="Code from your authenticator app">
            {({ id }) => (
              <TextField
                id={id}
                mono
                autoFocus
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={code}
                onChange={(event) =>
                  setCode(event.target.value.replace(/\D/g, ""))
                }
              />
            )}
          </FieldGroup>
          <FormError message={error} />
          <Button
            type="submit"
            kind="primary"
            size="lg"
            block
            busy={busy}
            busyLabel="Checking"
            disabled={code.length !== 6}
          >
            Turn on two-factor
          </Button>
        </form>
      )}
    </>
  );
}

/** A QR code drawn as SVG squares, so nothing is fetched and no inline style is needed. */
function QrCode({ text }: { text: string }) {
  const { data, size } = encode(text, { ecc: "M", border: 2 });
  const cells: string[] = [];
  data.forEach((row, y) =>
    row.forEach((on, x) => on && cells.push(`M${x} ${y}h1v1h-1z`)),
  );
  return (
    <svg
      className="qr"
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label="QR code for your authenticator app"
    >
      <rect width={size} height={size} className="qr-ground" />
      <path d={cells.join("")} className="qr-ink" />
    </svg>
  );
}

/** The page for a signed-in admin who still needs a passkey or two-factor. */
export function StrongSignInPage({ me, onDone }: { me: Me; onDone(): void }) {
  return (
    <AuthFrame
      brand={
        <>
          Cilica <span>admin</span>
        </>
      }
    >
      <StrongSignInSetup me={me} onDone={onDone} />
      <button
        type="button"
        className="linkbtn"
        onClick={() => void signOut().then(onDone)}
      >
        Sign out
      </button>
    </AuthFrame>
  );
}

// ---------- First-run setup ---------- //

/** Setup's four steps. */
const STEPS = ["Setup code", "Owner account", "Passkey", "Name"] as const;

/**
 * First-run setup (plan §13): the setup code from the server's log, the owner account, a passkey
 * (or authenticator app), then the server's name. Ends in the dashboard.
 */
export function SetupPage({
  me,
  onSignedIn,
  onFinish,
}: {
  me: Me | null;
  onSignedIn(): Promise<Me | null>;
  onFinish(): void;
}) {
  const [needed, setNeeded] = useState<boolean | null>(null);
  const [step, setStep] = useState(0);
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [rules, setRules] = useState<PasswordRules>(DEFAULT_RULES);
  const [serverName, setServerName] = useState("");
  const [owner, setOwner] = useState<Me | null>(me);
  const [publicUrl, setPublicUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const strength = checkPassword(password, rules, { email, name });

  // The server's password rules, which only the browser can check (OPAQUE)
  useEffect(() => {
    getCapabilities().then(
      (server) => setRules(server.signIn.passwordRules ?? DEFAULT_RULES),
      () => undefined,
    );
  }, []);

  // Take the code from the link, then drop it from the address bar and history
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const fromLink = params.get("code");
    if (fromLink) {
      setCode(fromLink);
      history.replaceState(null, "", "/admin/setup");
    }
    setupNeeded().then(setNeeded, (caught) => setError(messageOf(caught)));
  }, []);

  // The last step shows the public URL, which only the environment sets
  useEffect(() => {
    if (step !== 3) return;
    api.get<{ publicUrl: string }>("/system").then(
      (system) => setPublicUrl(system.publicUrl),
      () => undefined,
    );
  }, [step]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setBusy(false);
    }
  };

  const frame = (children: ReactNode) => (
    <AuthFrame brand="Set up your Cilica server">
      <div>
        <div className="steps" aria-hidden="true">
          {STEPS.map((label, index) => (
            <i
              key={label}
              className={index < step ? "done" : index === step ? "cur" : ""}
            />
          ))}
        </div>
        <div className="stepinfo">
          <span>
            Step {step + 1} of {STEPS.length}
          </span>
          <span>Owner account, passkey, name</span>
        </div>
      </div>
      <div className="setup-step" key={step}>
        {children}
      </div>
    </AuthFrame>
  );

  if (needed === false && step < 2)
    return (
      <AuthFrame brand="Cilica admin">
        <h1>This server is already set up</h1>
        <p>
          It has an owner, so setup is closed for good. Sign in to manage it.
        </p>
        <Button kind="primary" size="lg" block onClick={onFinish}>
          Sign in
        </Button>
      </AuthFrame>
    );

  if (step === 0)
    return frame(
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          setStep(1);
        }}
      >
        <h1>Enter the setup code</h1>
        <p>
          The server printed a one-time code in its log when it started. It
          proves you're the person running it.
        </p>
        <div className="logline">
          this server has no owner yet; open the dashboard and use this setup
          code <b>setupUrl=…/admin/setup?code=…</b>
        </div>
        <FieldGroup label="Setup code" error={error}>
          {({ id, invalid }) => (
            <TextField
              id={id}
              mono
              autoFocus={!code}
              autoComplete="off"
              spellCheck={false}
              invalid={invalid}
              placeholder="xxxxxx-xxxxxx-xxxxxx-xxxxxx-xxx"
              value={code}
              onChange={(event) => setCode(event.target.value.trim())}
            />
          )}
        </FieldGroup>
        <Button
          type="submit"
          kind="primary"
          size="lg"
          block
          disabled={code.length < 10}
          autoFocus={!!code}
        >
          Continue
        </Button>
        <p className="fineprint">
          <Icon name="info" />
          Lost the log? Run{" "}
          <code className="code-inline">cilica-server setup-code</code> to print
          a new code. The old one stops working.
        </p>
      </form>,
    );

  if (step === 1)
    return frame(
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          void run(async () => {
            try {
              await completeSetup({
                code,
                name: name.trim(),
                email: email.trim(),
                password,
              });
            } catch (caught) {
              // A wrong or expired code sends them back to fix it
              if (
                caught instanceof Error &&
                "status" in caught &&
                caught.status === 403
              ) {
                setStep(0);
              }
              throw caught;
            }
            await signInWithPassword(email.trim(), password);
            setOwner(await onSignedIn());
            setStep(2);
          });
        }}
      >
        <h1>Create the owner account</h1>
        <p>The owner can do everything here, including adding other admins.</p>
        <FieldGroup label="Your name">
          {({ id }) => (
            <TextField
              id={id}
              autoFocus
              autoComplete="name"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          )}
        </FieldGroup>
        <FieldGroup label="Email">
          {({ id }) => (
            <TextField
              id={id}
              type="email"
              autoComplete="username"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          )}
        </FieldGroup>
        <FieldGroup label="Password" help={strength.text}>
          {({ id, describedBy }) => (
            <TextField
              id={id}
              type="password"
              autoComplete="new-password"
              aria-describedby={describedBy}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          )}
        </FieldGroup>
        <FormError message={error} />
        <Button
          type="submit"
          kind="primary"
          size="lg"
          block
          busy={busy}
          busyLabel="Creating the account"
          disabled={!name.trim() || !email.includes("@") || !strength.ok}
        >
          Create the owner account
        </Button>
      </form>,
    );

  if (step === 2 && owner)
    return frame(
      <StrongSignInSetup
        me={owner}
        heading="Add a passkey"
        onDone={() => setStep(3)}
      />,
    );

  return frame(
    <form
      className="stack"
      onSubmit={(event) => {
        event.preventDefault();
        void run(async () => {
          if (serverName.trim())
            await api.put("/settings/server.name", {
              value: serverName.trim(),
            });
          onFinish();
        });
      }}
    >
      <h1>Name this server</h1>
      <p>
        People see this name when they sign in from the app, and in emails from
        the server.
      </p>
      <FieldGroup
        label="Server name"
        help="Leave it empty to keep the name Cilica."
      >
        {({ id, describedBy }) => (
          <TextField
            id={id}
            autoFocus
            aria-describedby={describedBy}
            placeholder="Cilica"
            maxLength={60}
            value={serverName}
            onChange={(event) => setServerName(event.target.value)}
          />
        )}
      </FieldGroup>
      <div className="fgroup">
        <span className="lbl" id="setup-url">
          Public URL
        </span>
        <div
          className="field field-locked"
          role="textbox"
          aria-readonly="true"
          aria-labelledby="setup-url"
          aria-describedby="setup-url-help"
          tabIndex={0}
        >
          <span className="val">{publicUrl ?? "…"}</span>
          <Icon name="lock" />
        </div>
        <p className="help help-lock" id="setup-url-help">
          Set by <code>CILICA_PUBLIC_URL</code> in the environment. Change it
          there and restart the server.
        </p>
      </div>
      <FormError message={error} />
      <Button
        type="submit"
        kind="primary"
        size="lg"
        block
        busy={busy}
        busyLabel="Saving"
      >
        Open the dashboard
      </Button>
    </form>,
  );
}
