import type { Settings } from "../settings/settings.ts";

/**
 * Who may create an account here (the `signup.policy` setting): anyone, people with an allowed
 * email domain, or nobody but those an admin adds. Account creation checks it, and sharing asks it
 * whether someone without an account could join, so a share invite never gets round it.
 */
export class SignupPolicy {
  constructor(private readonly settings: Settings) {}

  /** Why `email` can't sign up, in words for people, or `null` when it can. */
  async refusal(email: string): Promise<string | null> {
    const policy = await this.settings.get("signup.policy");

    switch (policy) {
      // Anyone can sign up
      case "open":
        return null;

      // Only allowed email domains
      case "domains": {
        const domain = email.split("@").pop()?.toLowerCase() ?? "";
        const allowed = await this.settings.get("signup.allowedDomains");
        if (allowed.includes(domain)) return null;
        return "This server only lets people with certain email addresses sign up. Ask its admin to create an account for you.";
      }

      // Invite only, or closed
      case "invite":
        return "This server is invite only. Ask its admin to create an account for you.";
      case "closed":
        return "This server isn't taking new accounts.";
    }
  }

  /** Whether `email` could create an account. */
  async allows(email: string): Promise<boolean> {
    return (await this.refusal(email)) === null;
  }
}
