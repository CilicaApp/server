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
import { AlertIcon, DoneTick, EyeIcon, EyeOffIcon } from "./icons.tsx";
import { followLink } from "./router.ts";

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

/** The page frame: the Cilica mark and server name, the content column and the ridgeline art. */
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
      <Ridgeline />
    </div>
  );
}

/** Six ridges fading into the distance, as in Cilica's icon and setup window. Decorative. */
function Ridgeline() {
  const ridges = [
    "M-32 22 Q-16 17 0 22 T32 22 T64 22 T96 22 T128 22 T160 22 V64 H-32Z",
    "M-9 29.5 Q7 24.9 23 29.5 T55 29.5 T87 29.5 T119 29.5 T151 29.5 V64 H-32Z",
    "M-18 37 Q-2 32.8 14 37 T46 37 T78 37 T110 37 T142 37 V64 H-32Z",
    "M-27 44.5 Q-11 40.7 5 44.5 T37 44.5 T69 44.5 T101 44.5 T133 44.5 V64 H-32Z",
    "M-4 52 Q12 48.6 28 52 T60 52 T92 52 T124 52 T156 52 V64 H-32Z",
    "M-13 59.5 Q3 56.5 19 59.5 T51 59.5 T83 59.5 T115 59.5 T147 59.5 V64 H-32Z",
  ];
  return (
    <div className="ridgeline" aria-hidden="true">
      <svg
        viewBox="0 14 128 50"
        preserveAspectRatio="xMidYMax slice"
        focusable="false"
      >
        {ridges.map((d, index) => (
          <path key={d} d={d} className={`ridge ridge-${index + 1}`} />
        ))}
      </svg>
    </div>
  );
}

/**
 * One step of a flow: a heading, a short lead and the step's content. When a step appears, focus
 * moves to its heading so screen readers announce where the person is now, unless a field in the
 * step already took focus (`autoFocus`), which is where typing should start.
 */
export function Step({
  title,
  lead,
  icon,
  children,
}: {
  title: string;
  lead?: ReactNode;
  /** A mark above the heading, such as the finished tick. */
  icon?: ReactNode;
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
      {icon}
      <h1 ref={heading} tabIndex={-1}>
        {title}
      </h1>
      {lead && <p className="lead">{lead}</p>}
      {children}
    </section>
  );
}

/** A finished step: a tick that draws itself, a heading and what happens next. */
export function Done({
  title,
  children,
}: {
  title: string;
  children?: ReactNode;
}) {
  return (
    <Step
      title={title}
      icon={
        <div className="done-mark">
          <DoneTick />
        </div>
      }
    >
      {children}
    </Step>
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

/** How a password measures up, said plainly. */
export function passwordHint(password: string): { ok: boolean; text: string } {
  const length = [...password].length;
  if (length === 0) {
    return {
      ok: false,
      text: "Use at least 10 characters. A few unrelated words are easy to remember and hard to guess.",
    };
  }
  if (length < 10) {
    const left = 10 - length;
    return {
      ok: false,
      text: `${left} more character${left === 1 ? "" : "s"} to go.`,
    };
  }
  if (length < 14 || new Set(password).size < 6) {
    return {
      ok: true,
      text: "Long enough. Longer is stronger: add another word if you like.",
    };
  }
  return {
    ok: true,
    text: "Strong length. Keep it somewhere safe, like a password manager.",
  };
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
  tone?: "danger" | "info";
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
          <div>{children}</div>
        </div>
      )}
    </div>
  );
}
