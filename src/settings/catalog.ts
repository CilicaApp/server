import { z } from "zod";

/**
 * One runtime setting: its schema, default, whether it's a secret, and the environment variable
 * that fixes it. A setting fixed by the environment can't be changed from the dashboard or API.
 */
export interface SettingDefinition<S extends z.ZodType> {
  schema: S;
  default: z.output<S>;
  /** Secrets are sealed at rest and never returned by the dashboard or API, only replaced. */
  secret?: boolean;
  /** Environment variable that overrides the stored value. Parsed with `schema` (JSON for non-strings). */
  env?: string;
  /** Short description shown in the dashboard. */
  description: string;
}

/** Helper that keeps the value type attached to each definition. */
function setting<S extends z.ZodType>(
  definition: SettingDefinition<S>,
): SettingDefinition<S> {
  return definition;
}

/** Optional absolute https URL, or empty for none. */
const optionalUrl = z.union([z.url({ protocol: /^https?$/ }), z.literal("")]);

/**
 * Every runtime setting the server knows. Settings needed before the database is reachable live in
 * `Config` instead. Adding a setting here makes it appear in the dashboard and the management API.
 */
export const SETTINGS = {
  "server.name": setting({
    schema: z.string().trim().min(1).max(60),
    default: "Cilica",
    env: "CILICA_SERVER_NAME",
    description: "Shown in the app when people sign in, and in emails.",
  }),

  "signup.policy": setting({
    schema: z.enum(["open", "invite", "domains", "closed"]),
    default: "invite",
    env: "CILICA_SIGNUP_POLICY",
    description:
      "Who can create an account: anyone, only people invited, people with an allowed email domain, or nobody.",
  }),
  "signup.allowedDomains": setting({
    schema: z
      .array(
        z
          .string()
          .trim()
          .toLowerCase()
          .regex(/^[a-z0-9.-]+\.[a-z]{2,}$/),
      )
      .max(200),
    default: [],
    env: "CILICA_SIGNUP_DOMAINS",
    description: "Email domains that can sign up when the policy is 'domains'.",
  }),

  "auth.password": setting({
    schema: z.boolean(),
    default: true,
    description:
      "Allow signing in with an email and password. Passwords also unlock people's notes on a new device; with this off, they use a passkey or their recovery key.",
  }),
  "auth.passwordMinLength": setting({
    schema: z.number().int().min(8).max(128),
    default: 12,
    env: "CILICA_PASSWORD_MIN_LENGTH",
    description:
      "The fewest characters a new password can have. Checked where people choose it; the server never sees passwords.",
  }),
  "auth.passwordCharacterTypes": setting({
    schema: z.number().int().min(1).max(4),
    default: 1,
    env: "CILICA_PASSWORD_CHARACTER_TYPES",
    description:
      "How many kinds of character a new password must mix: lowercase, uppercase, digits and symbols. Length matters more; 1 asks for none in particular.",
  }),
  "auth.passwordBlockCommon": setting({
    schema: z.boolean(),
    default: true,
    env: "CILICA_PASSWORD_BLOCK_COMMON",
    description:
      "Refuse new passwords that are widely used, made of one repeated character or sequence, or contain the person's email or name.",
  }),
  "auth.passwordAttempts": setting({
    schema: z.number().int().min(3).max(100),
    default: 10,
    env: "CILICA_PASSWORD_ATTEMPTS",
    description:
      "How many password sign-ins one account can try in 15 minutes before the server makes it wait. Applies to unknown emails too, so it never reveals who has an account.",
  }),
  "email.transport": setting({
    schema: z.enum(["log", "smtp", "resend", "postmark"]),
    default: "log",
    env: "CILICA_EMAIL_TRANSPORT",
    description:
      "How the server sends email. 'log' only writes that an email would have been sent, for trying things out.",
  }),
  "email.from": setting({
    schema: z.string().trim().max(200),
    default: "",
    env: "CILICA_EMAIL_FROM",
    description: "The From address, for example: Cilica <hello@example.com>.",
  }),
  "email.smtpUrl": setting({
    schema: z
      .string()
      .trim()
      .regex(/^smtps?:\/\//),
    default: "",
    secret: true,
    env: "SMTP_URL",
    description: "SMTP server, as smtps://user:password@host:465.",
  }),
  "email.apiKey": setting({
    schema: z.string().trim().min(1),
    default: "",
    secret: true,
    env: "CILICA_EMAIL_API_KEY",
    description: "API key for Resend or Postmark.",
  }),

  "webEditor.enabled": setting({
    schema: z.boolean(),
    default: false,
    env: "CILICA_WEB_EDITOR",
    description:
      "Let people whose plan includes it use Cilica in their browser at /app. Turning it on downloads the latest release from GitHub; turning it off stops browsers that are already signed in, too.",
  }),
  "webEditor.autoUpdate": setting({
    schema: z.boolean(),
    default: true,
    env: "CILICA_WEB_EDITOR_AUTO_UPDATE",
    description:
      "While the web editor is on, check GitHub for a new release every 6 hours and install it.",
  }),

  "sharing.enabled": setting({
    schema: z.boolean(),
    default: true,
    env: "CILICA_SHARING",
    description:
      "Let people whose plan includes it share notes with other people. Turning it off stops new sharing; notes already shared stay readable to the people in them.",
  }),
  "sharing.links": setting({
    schema: z.boolean(),
    default: true,
    env: "CILICA_SHARING_LINKS",
    description:
      "Let people share a note with anyone who has its link. Turning it off closes every link at once.",
  }),
  "sharing.collaboration": setting({
    schema: z.boolean(),
    default: true,
    env: "CILICA_COLLABORATION",
    description:
      "Show who else is in a shared note, with their cursors, as they edit. Edits sync either way.",
  }),
  "sharing.inviteDays": setting({
    schema: z.number().int().min(1).max(90),
    default: 14,
    env: "CILICA_INVITE_DAYS",
    description:
      "How many days an invite to a shared note stays open for someone without an account.",
  }),

  "links.upgrade": setting({
    schema: optionalUrl,
    default: "",
    env: "CILICA_LINK_UPGRADE",
    description: "Where the app's Upgrade button goes. Leave empty to hide it.",
  }),
  "links.billing": setting({
    schema: optionalUrl,
    default: "",
    env: "CILICA_LINK_BILLING",
    description: "Where people manage billing. Leave empty to hide it.",
  }),
  "links.privacy": setting({
    schema: optionalUrl,
    default: "",
    env: "CILICA_LINK_PRIVACY",
    description: "Your privacy page.",
  }),
  "links.support": setting({
    schema: optionalUrl,
    default: "",
    env: "CILICA_LINK_SUPPORT",
    description: "Where people get help.",
  }),

  "remoteTasks.enabled": setting({
    schema: z.boolean(),
    default: true,
    env: "CILICA_REMOTE_TASKS",
    description:
      "Let people's scheduled tasks run on this server while their computers are off. Needs the task runner and an AI provider.",
  }),
  "remoteTasks.concurrency": setting({
    schema: z.number().int().min(1).max(64),
    default: 2,
    env: "CILICA_REMOTE_TASKS_CONCURRENCY",
    description: "How many task runs each task-runner node does at once.",
  }),
  "remoteTasks.maxRunMinutes": setting({
    schema: z.number().int().min(1).max(60),
    default: 10,
    description: "How long one task run may take before the server stops it.",
  }),
} as const;

export type SettingKey = keyof typeof SETTINGS;
/** The value type of a setting. */
export type SettingValue<K extends SettingKey> = z.output<
  (typeof SETTINGS)[K]["schema"]
>;
