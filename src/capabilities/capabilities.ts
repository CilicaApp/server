import type { Settings } from "../settings/settings.ts";

/** The client protocol this server speaks. Clients refuse servers outside their supported range. */
export const PROTOCOL_VERSION = 1;

/** The oldest client protocol this server still accepts (plan §16: current and previous). */
export const MIN_PROTOCOL_VERSION = 1;

/** Server version, from package.json at build time. */
export const SERVER_VERSION: string =
  (await import("../../package.json")).version ?? "0.0.0";

/**
 * Names of the features a server can offer. The client builds its UI from these. Most are also
 * plan features (`PlanFeatures`); `passkeyUnlock` is the server's alone: the `/unlock` page that
 * hands keys between the app and a passkey in the browser (crypto.md §11, §18).
 */
export type FeatureName =
  | "sync"
  | "backup"
  | "webEditor"
  | "sharing"
  | "linkSharing"
  | "collaboration"
  | "transcription"
  | "ai"
  | "remoteTasks"
  | "passkeyUnlock";

/** The rules a new password must meet, from the `auth.password*` settings. */
export interface PasswordRules {
  minLength: number;
  /** How many of lowercase, uppercase, digits and symbols it must mix (1 to 4). */
  characterTypes: number;
  /** Refuse widely used passwords and ones made from the person's email or name. */
  blockCommon: boolean;
}

/** What one feature looks like in the capabilities document. */
export interface FeatureDescriptor {
  /** Extra, feature-specific details (for example the transcription provider's name). */
  details?: Record<string, unknown>;
}

/** Reports whether a feature is currently available on this server, and its details. */
export type FeatureProbe = () => Promise<FeatureDescriptor | null>;

/** The public capabilities document (plan §4). */
export interface CapabilitiesDocument {
  name: string;
  version: string;
  protocol: { current: number; minimum: number };
  signIn: {
    password: boolean;
    passkey: boolean;
    /**
     * What a new password must meet. Passwords never reach the server (OPAQUE), so the pages
     * where people choose one check these; the server can't.
     */
    passwordRules: PasswordRules;
    social: string[];
  };
  signUp: "open" | "invite" | "domains" | "closed";
  features: Partial<Record<FeatureName, FeatureDescriptor>>;
  links: {
    upgrade?: string;
    billing?: string;
    privacy?: string;
    support?: string;
  };
  limits: { maxUploadBytes: number };
}

/** Largest single upload the server accepts. */
export const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;

/**
 * Builds the public capabilities document from settings and from feature modules, which each
 * register a probe saying whether they're set up. Nothing here is secret: anyone can read it
 * before signing in, so the app can show a server's name and what it offers.
 */
export class Capabilities {
  private readonly probes = new Map<FeatureName, FeatureProbe>();

  constructor(private readonly settings: Settings) {}

  /** Registers a feature. Its probe runs on every request for the document, so keep it cheap. */
  register(feature: FeatureName, probe: FeatureProbe): void {
    this.probes.set(feature, probe);
  }

  /** The current document. */
  async document(): Promise<CapabilitiesDocument> {
    // Ask each feature module whether it's available
    const features: CapabilitiesDocument["features"] = {};
    for (const [name, probe] of this.probes) {
      const descriptor = await probe();
      if (descriptor) features[name] = descriptor;
    }

    // Operator links, omitting empty ones
    const links: CapabilitiesDocument["links"] = {};
    for (const key of ["upgrade", "billing", "privacy", "support"] as const) {
      const value = await this.settings.get(`links.${key}`);
      if (value) links[key] = value;
    }

    return {
      name: await this.settings.get("server.name"),
      version: SERVER_VERSION,
      protocol: { current: PROTOCOL_VERSION, minimum: MIN_PROTOCOL_VERSION },
      signIn: {
        password: await this.settings.get("auth.password"),
        passkey: true,
        passwordRules: {
          minLength: await this.settings.get("auth.passwordMinLength"),
          characterTypes: await this.settings.get(
            "auth.passwordCharacterTypes",
          ),
          blockCommon: await this.settings.get("auth.passwordBlockCommon"),
        },
        social: [],
      },
      signUp: await this.settings.get("signup.policy"),
      features,
      links,
      limits: { maxUploadBytes: MAX_UPLOAD_BYTES },
    };
  }
}
