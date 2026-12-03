import { HttpError } from "../http/errors.ts";
import type { Entitlements } from "../plans/entitlements.ts";
import type { Settings } from "../settings/settings.ts";
import type { WebEditorFiles } from "./files.ts";

/**
 * Whether someone can use the web editor: `ready`, or why not. `off` means the server's admin
 * turned it off, `not_installed` that this server has no build of it, `no_plan` that the
 * person's plan doesn't include it.
 */
export type WebEditorState = "ready" | "off" | "not_installed" | "no_plan";

/**
 * How much of the web editor someone gets once it's `ready`: everything (their plan includes it),
 * or only what's shared with them (guests don't pay, plan §9).
 */
export type WebEditorScope = "full" | "shared";

/** How long a person's answer is kept, so every request from a browser doesn't recompute it. */
const CACHE_MS = 30_000;
/** Answers kept before stale ones are dropped. */
const CACHE_LIMIT = 10_000;

/** What to tell a browser that can't use the web editor, written for people. */
const MESSAGES: Record<Exclude<WebEditorState, "ready">, string> = {
  off: "The web editor is turned off on this server. Use Cilica on your computer, or ask whoever runs the server.",
  not_installed:
    "This server doesn't have the web editor installed. Use Cilica on your computer, or ask whoever runs the server.",
  no_plan:
    "Your plan doesn't include the web editor. Upgrade your plan to use Cilica in your browser, or use Cilica on your computer.",
};

/** What to tell a browser that opens only what's shared with it when it asks for its own notes. */
const SHARED_ONLY =
  "Your plan includes only notes shared with you in the browser, not your own notes. Upgrade your plan to use all your notes in Cilica in your browser, or use Cilica on your computer.";

/**
 * Whether a device reaches the account's own notes (its personal space, that space's keys, and
 * tasks that read it). `scope` is a browser's web editor scope; other devices have none and do.
 */
export function reachesPersonal(scope: WebEditorScope | undefined): boolean {
  return scope !== "shared";
}

/** Throws a 403 saying why, unless a device with this `scope` reaches the account's own notes. */
export function assertReachesPersonal(scope: WebEditorScope | undefined): void {
  if (!reachesPersonal(scope))
    throw new HttpError(403, "web_editor_shared_only", SHARED_ONLY);
}

/**
 * Decides who can use the web editor (plan §18, phase 7): the server's setting, a build to
 * serve, and the `webEditor` entitlement. The same answer gates the editor's page and every
 * request from a browser registered as a device, so turning the setting off or losing the plan
 * stops browsers that are already open, within `CACHE_MS`.
 */
export class WebEditorAccess {
  private readonly people = new Map<
    string,
    { state: WebEditorState; scope: WebEditorScope; at: number }
  >();
  /** Whether someone without the plan has notes shared with them; set by sharing. */
  private guest: (userId: string) => Promise<boolean> = async () => false;

  constructor(
    private readonly settings: Settings,
    private readonly entitlements: Entitlements,
    readonly files: WebEditorFiles,
  ) {}

  /** Lets people without the plan in for what's shared with them. */
  allowGuests(check: (userId: string) => Promise<boolean>): void {
    this.guest = check;
  }

  /** Whether this server offers the web editor at all. */
  async serverState(): Promise<"ready" | "off" | "not_installed"> {
    if (!(await this.settings.get("webEditor.enabled"))) return "off";
    return (await this.files.available()) ? "ready" : "not_installed";
  }

  /** Whether this person can use it now, and for everything or only what's shared with them. */
  async access(
    userId: string,
  ): Promise<{ state: WebEditorState; scope: WebEditorScope }> {
    const server = await this.serverState();
    if (server !== "ready") return { state: server, scope: "full" };
    const cached = this.people.get(userId);
    if (cached && Date.now() - cached.at < CACHE_MS) return cached;
    const { features } = await this.entitlements.forUser(userId);
    const answer: { state: WebEditorState; scope: WebEditorScope } =
      features.webEditor
        ? { state: "ready", scope: "full" }
        : (await this.guest(userId))
          ? { state: "ready", scope: "shared" }
          : { state: "no_plan", scope: "full" };
    this.remember(userId, answer);
    return answer;
  }

  /**
   * Throws a 403 saying why, unless this person can use the web editor now. Returns how much of
   * it they get, which every request from their browser is held to (`assertReachesPersonal`).
   */
  async require(userId: string): Promise<WebEditorScope> {
    const { state, scope } = await this.access(userId);
    if (state !== "ready") {
      throw new HttpError(403, "web_editor_unavailable", MESSAGES[state]);
    }
    return scope;
  }

  /** Keeps an answer, dropping stale ones once there are many. */
  private remember(
    userId: string,
    answer: { state: WebEditorState; scope: WebEditorScope },
  ): void {
    const now = Date.now();
    if (this.people.size >= CACHE_LIMIT) {
      for (const [id, entry] of this.people) {
        if (now - entry.at >= CACHE_MS) this.people.delete(id);
      }
    }
    this.people.set(userId, { ...answer, at: now });
  }

  /** Forgets a person's cached answer (their entitlements changed). */
  forget(userId: string): void {
    this.people.delete(userId);
  }
}
