/**
 * The building blocks of the account pages, styled after Cilica's design system (pages.css holds
 * every style; components never set raw styling). Pages compose these and own their own state.
 */
import {
  type ButtonHTMLAttributes,
  createContext,
  type FormEvent,
  type InputHTMLAttributes,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type { Capabilities } from "./api.ts";
import { Art, type ArtName } from "./art.tsx";
import {
  AlertIcon,
  EyeIcon,
  EyeOffIcon,
  MailIcon,
  WarnIcon,
} from "./icons.tsx";
import { followLink } from "./router.ts";
import { Scene } from "./scene.tsx";

// ---------- Server context ---------- //

/** The server's capabilities, loaded once for every page. */
export const ServerContext = createContext<Capabilities | null>(null);

/** The server's capabilities. Only used inside `App`, which waits for them. */
export function useServer(): Capabilities {
  const server = useContext(ServerContext);
  if (!server) throw new Error("useServer outside ServerContext");
  return server;
}

// ---------- Layout ---------- //

/** The page frame: the Cilica mark and server name, the content column and the pixel scene. */
export function Shell({
  server,
  children,
}: {
  server: string | null;
  children: ReactNode;
}) {
  const links = useContext(ServerContext)?.links;
  return (
    <div className="shell">
      <header className="shell-band">
        <span className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-name">Cilica</span>
        </span>
        {server && server !== "Cilica" && (
          <span className="brand-server">{server}</span>
        )}
      </header>
      <main className="shell-main">{children}</main>
      {(links?.privacy || links?.support) && (
        <footer className="shell-foot">
          {links.privacy && <a href={links.privacy}>Privacy</a>}
          {links.support && <a href={links.support}>Help</a>}
        </footer>
      )}
      <Scene />
    </div>
  );
}

/**
 * One step of a flow: a pixel illustration, a heading, a short lead and the step's content. When a
 * step appears, focus moves to its heading so screen readers announce where the person is now,
 * unless a field in the step already took focus (`autoFocus`), which is where typing should start.
 */
export function Step({
  title,
  lead,
  art,
  above,
  children,
}: {
  title: string;
  lead?: ReactNode;
  /** The illustration above the heading. */
  art?: ArtName;
  /** Something above the illustration, such as the sign-up progress rail. */
  above?: ReactNode;
  children?: ReactNode;
}) {
  const section = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!section.current?.contains(document.activeElement)) {
      heading.current?.focus({ preventScroll: true });
    }
  }, []);

  return (
    <section className="step" ref={section}>
      {above}
      {art && <Art name={art} />}
      <h1 ref={heading} tabIndex={-1}>
        {title}
      </h1>
      {lead && <p className="lead">{lead}</p>}
      {children}
    </section>
  );
}

/** A finished step: the tick illustration, a heading and what happens next. */
export function Done({
  title,
  lead,
  art = "check",
  children,
}: {
  title: string;
  lead?: ReactNode;
  art?: ArtName;
  children?: ReactNode;
}) {
  return (
    <Step title={title} lead={lead} art={art}>
      {children}
    </Step>
  );
}

/** Where a new account is up to: the steps from signing up to opening notes, the current one marked. */
export function Rail({ at }: { at: 0 | 1 | 2 }) {
  const steps = ["Account", "Confirm email", "Your notes"];
  return (
    <ol className="rail" aria-label="Setting up your account">
      {steps.map((step, i) => (
        <li
          key={step}
          data-state={i < at ? "done" : i === at ? "now" : undefined}
          aria-current={i === at ? "step" : undefined}
        >
          {step}
        </li>
      ))}
    </ol>
  );
}

/** A quiet card that says what happens next, one short paragraph per point. */
export function NextCard({ children }: { children: ReactNode }) {
  return <div className="next-card">{children}</div>;
}

/** How long a page that moves on by itself waits; pages.css fills the countdown bar over the same time. */
export const COUNTDOWN_MS = 1500;

/** A line that says the page moves on by itself, with a bar that fills over `COUNTDOWN_MS`. */
export function Countdown({ children }: { children: ReactNode }) {
  return (
    <div className="countdown" role="status">
      <span>{children}</span>
      <span className="countdown-bar" aria-hidden="true" />
    </div>
  );
}

/** Webmail for the address domains most people use, so "Check your email" can open the right inbox. */
const WEBMAIL: Record<string, { name: string; url: string }> = {
  "gmail.com": { name: "Gmail", url: "https://mail.google.com/" },
  "googlemail.com": { name: "Gmail", url: "https://mail.google.com/" },
  "outlook.com": { name: "Outlook", url: "https://outlook.live.com/mail/" },
  "hotmail.com": { name: "Outlook", url: "https://outlook.live.com/mail/" },
  "live.com": { name: "Outlook", url: "https://outlook.live.com/mail/" },
  "icloud.com": { name: "iCloud Mail", url: "https://www.icloud.com/mail/" },
  "me.com": { name: "iCloud Mail", url: "https://www.icloud.com/mail/" },
  "yahoo.com": { name: "Yahoo Mail", url: "https://mail.yahoo.com/" },
  "proton.me": { name: "Proton Mail", url: "https://mail.proton.me/" },
  "protonmail.com": { name: "Proton Mail", url: "https://mail.proton.me/" },
  "fastmail.com": { name: "Fastmail", url: "https://app.fastmail.com/" },
};

/** A button that opens the inbox for `email` in a new tab, when its domain is one we know. */
export function OpenInbox({
  email,
  variant = "primary",
}: {
  email: string;
  variant?: "primary" | "secondary";
}) {
  const mail = WEBMAIL[email.split("@").pop()?.toLowerCase() ?? ""];
  if (!mail) return null;
  return (
    <a
      className={`button button-${variant}`}
      href={mail.url}
      target="_blank"
      rel="noopener noreferrer"
    >
      <span className="button-label">
        <MailIcon size={16} />
        Open {mail.name}
      </span>
    </a>
  );
}

/** An email address in a pill with a button to change it, at the top of a later step. */
export function EmailChip({
  email,
  onChange,
}: {
  email: string;
  onChange: () => void;
}) {
  return (
    <p className="chip">
      <span>{email}</span>
      <button type="button" onClick={onChange}>
        Change
      </button>
    </p>
  );
}

/** A centred placeholder while a page loads what it needs. */
export function Loading() {
  return (
    <div className="loading" role="status">
      <Spinner />
      <span className="visually-hidden">Loading</span>
    </div>
  );
}

// ---------- Forms ---------- //

/** A form that never reloads the page. */
export function Form({
  onSubmit,
  children,
  label,
}: {
  onSubmit: () => void;
  children: ReactNode;
  label?: string;
}) {
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSubmit();
  };
  return (
    <form className="form" onSubmit={submit} noValidate aria-label={label}>
      {children}
    </form>
  );
}

type FieldProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "onChange" | "value"
> & {
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** Shown under the field, announced with it. */
  hint?: ReactNode;
  /** Marks the field invalid and replaces the hint. */
  error?: string | null;
  /** Something beside the label, like a "Forgot password?" link. */
  aside?: ReactNode;
  /** Something inside the field's end, like a show password button. */
  trailing?: ReactNode;
};

/** A labelled text field with an optional hint or error. */
export function Field({
  label,
  value,
  onChange,
  hint,
  error,
  aside,
  trailing,
  className,
  ...input
}: FieldProps) {
  const id = useId();
  const note = error ?? hint;
  return (
    <div className="field">
      <div className="field-label">
        <label htmlFor={id}>{label}</label>
        {aside}
      </div>
      <div
        className={`input${error ? " input-error" : ""}${className ? ` ${className}` : ""}`}
      >
        <input
          id={id}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={note ? `${id}-note` : undefined}
          {...input}
        />
        {trailing}
      </div>
      {note && (
        <div id={`${id}-note`} className={error ? "field-error" : "field-hint"}>
          {note}
        </div>
      )}
    </div>
  );
}

/** A password field with a button to show what's typed. */
export function PasswordField(props: Omit<FieldProps, "type" | "trailing">) {
  const [visible, setVisible] = useState(false);
  return (
    <Field
      {...props}
      type={visible ? "text" : "password"}
      spellCheck={false}
      autoCapitalize="off"
      trailing={
        <button
          type="button"
          className="icon-button"
          aria-label={visible ? "Hide password" : "Show password"}
          aria-pressed={visible}
          title={visible ? "Hide password" : "Show password"}
          onClick={() => setVisible((shown) => !shown)}
        >
          {visible ? <EyeOffIcon size={16} /> : <EyeIcon size={16} />}
        </button>
      }
    />
  );
}

/** A password's strength as a four-part meter over the plain-words hint, for a field's `hint`. */
export function PasswordMeter({ password }: { password: string }) {
  const { ok, text, level } = passwordHint(password);
  return (
    <span className="meter-hint">
      <span className="meter" data-ok={ok || undefined} aria-hidden="true">
        {[1, 2, 3, 4].map((part) => (
          <span key={part} data-on={part <= level || undefined} />
        ))}
      </span>
      <span data-ok={ok || undefined}>{text}</span>
    </span>
  );
}

/** How a password measures up, said plainly, with a level from 0 (empty) to 4 (strong). */
export function passwordHint(password: string): {
  ok: boolean;
  text: string;
  level: number;
} {
  const length = [...password].length;
  if (length === 0) {
    return {
      ok: false,
      level: 0,
      text: "Use at least 10 characters. A few unrelated words are easy to remember and hard to guess.",
    };
  }
  if (length < 10) {
    const left = 10 - length;
    return {
      ok: false,
      level: length < 5 ? 1 : 2,
      text: `${left} more character${left === 1 ? "" : "s"} to go.`,
    };
  }
  if (length < 14 || new Set(password).size < 6) {
    return {
      ok: true,
      level: 3,
      text: "Long enough. Longer is stronger: add another word if you like.",
    };
  }
  return {
    ok: true,
    level: 4,
    text: "Strong length. Keep it somewhere safe, like a password manager.",
  };
}

/**
 * A one-time code shown as separate boxes, one per character, split into two groups. Underneath
 * it's one ordinary input laid over the boxes, so typing, pasting, autofill and screen readers all
 * work as they would with a plain field.
 */
export function CodeInput({
  label,
  length,
  value,
  onChange,
  error,
  hint,
  ...input
}: Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "onChange" | "value" | "maxLength"
> & {
  label: string;
  length: number;
  value: string;
  onChange: (value: string) => void;
  error?: string | null;
  hint?: ReactNode;
}) {
  const id = useId();
  const note = error ?? hint;
  const split = Math.ceil(length / 2);
  const current = Math.min(value.length, length - 1);
  return (
    <div className="field">
      <label htmlFor={id} className="visually-hidden">
        {label}
      </label>
      <div className={`code${error ? " code-error" : ""}`}>
        <input
          id={id}
          className="code-input"
          value={value}
          maxLength={length}
          onChange={(event) => onChange(event.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={note ? `${id}-note` : undefined}
          {...input}
        />
        <span className="code-boxes" aria-hidden="true">
          {Array.from({ length }, (_, i) => (
            <span key={i} className="code-group-item">
              {i === split && <span className="code-gap" />}
              <span
                className="code-box"
                data-current={i === current || undefined}
              >
                {value[i] ?? ""}
              </span>
            </span>
          ))}
        </span>
      </div>
      {note && (
        <div id={`${id}-note`} className={error ? "field-error" : "field-hint"}>
          {note}
        </div>
      )}
    </div>
  );
}

// ---------- Buttons and links ---------- //

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  /** Keeps the button's size and shows a spinner in place of the label. */
  loading?: boolean;
  icon?: ReactNode;
};

/** A button in one of Cilica's variants. Large and full width inside forms. */
export function Button({
  variant = "secondary",
  loading = false,
  icon,
  children,
  className,
  disabled,
  type = "button",
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={`button button-${variant}${className ? ` ${className}` : ""}`}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      <span className="button-label" data-hidden={loading || undefined}>
        {icon}
        {children}
      </span>
      {loading && <Spinner />}
    </button>
  );
}

/** A 14px spinner. Static under Reduce motion. */
export function Spinner() {
  return <span className="spinner" aria-hidden="true" />;
}

/** A link to another account page, followed without a reload. */
export function PageLink({
  href,
  children,
}: {
  href: string;
  children: ReactNode;
}) {
  return (
    <a href={href} onClick={followLink}>
      {children}
    </a>
  );
}

/** A thin rule with a word in the middle, between ways of signing in. */
export function Divider({ children }: { children: ReactNode }) {
  return (
    <div className="divider" role="separator">
      <span>{children}</span>
    </div>
  );
}

// ---------- Messages ---------- //

/**
 * A message about the last action. Errors are announced at once (`role="alert"`); other notes
 * politely. Rendered even when empty so the live region exists before it has anything to say.
 */
export function Notice({
  tone = "danger",
  children,
}: {
  tone?: "danger" | "warning" | "info";
  children?: ReactNode;
}) {
  return (
    <div
      className="notice-region"
      role={tone === "danger" ? "alert" : "status"}
    >
      {children && (
        <div className={`notice notice-${tone}`}>
          {tone === "danger" && <AlertIcon size={16} />}
          {tone === "warning" && <WarnIcon size={16} />}
          <div>{children}</div>
        </div>
      )}
    </div>
  );
}
