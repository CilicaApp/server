import type { Email } from "./mailer.ts";

/** Escapes text for safe inclusion in HTML. */
function escape(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/**
 * Builds a short, plain email with one action link. Plain text first; the HTML version is the
 * same words with the link as a button. No tracking pixels, no remote images.
 */
function actionEmail(
  to: string,
  subject: string,
  lines: string[],
  action: { label: string; url: string },
  footer: string,
): Email {
  const text = [
    ...lines,
    "",
    `${action.label}: ${action.url}`,
    "",
    footer,
  ].join("\n");
  const html = `<!doctype html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:15px;line-height:1.5;color:#1d1d1f;max-width:520px;margin:32px auto;padding:0 16px">
${lines.map((line) => `<p>${escape(line)}</p>`).join("\n")}
<p><a href="${escape(action.url)}" style="display:inline-block;padding:10px 18px;border-radius:8px;background:#1d1d1f;color:#fff;text-decoration:none">${escape(action.label)}</a></p>
<p style="color:#6e6e73;font-size:13px">${escape(footer)}</p>
</body></html>`;
  return { to, subject, text, html };
}

/**
 * The emails the server sends. Copy follows Cilica's voice: sentence case, plain verbs, says why
 * the person got the email and what to do if they didn't expect it.
 */
export class EmailTemplates {
  constructor(private readonly serverName: () => Promise<string>) {}

  /** Confirms an email address after sign-up. */
  async verifyEmail(to: string, url: string): Promise<Email> {
    const name = await this.serverName();
    return actionEmail(
      to,
      `Confirm your email for ${name}`,
      [
        `Confirm this is your email address to finish setting up your ${name} account.`,
      ],
      { label: "Confirm email", url },
      "If you didn't create an account, you can ignore this email.",
    );
  }

  /**
   * A link to choose a password for an account an admin added. Choosing it also confirms the
   * email; the person then signs in and sets up their notes.
   */
  async welcome(to: string, url: string): Promise<Email> {
    const name = await this.serverName();
    return actionEmail(
      to,
      `Your ${name} account is ready`,
      [
        `An account on ${name} was made for you. Choose a password to sign in. The link expires in 7 days.`,
      ],
      { label: "Choose a password", url },
      "If you weren't expecting this, you can ignore this email. Nothing happens until you choose a password.",
    );
  }

  /**
   * A password reset link. The password also unlocks the person's notes, so a reset says how
   * they unlock them afterwards; the keys themselves are never touched here.
   */
  async resetPassword(to: string, url: string): Promise<Email> {
    const name = await this.serverName();
    return actionEmail(
      to,
      `Reset your ${name} password`,
      [
        `Use this link to choose a new password for ${name}. It expires in 1 hour.`,
        "Your notes are locked with your own keys, which your old password opened. After the reset, unlock them once with a passkey or your recovery key, and your new password will open them from then on.",
      ],
      { label: "Choose a new password", url },
      "If you didn't ask for this, you can ignore this email. Your password hasn't changed.",
    );
  }

  /**
   * Tells someone a note was shared with them. It carries no key: they sign up or sign in, and
   * the sharer's device shares the key once they have one of their own.
   */
  async shareInvite(to: string, url: string, sharer: string): Promise<Email> {
    const name = await this.serverName();
    const who = sharer.trim() || "Someone";
    return actionEmail(
      to,
      `${who} shared a note with you`,
      [
        `${who} shared a note with you on ${name}.`,
        `Sign in or create an account with this email address to open it, in your browser or in the Cilica app. Notes on ${name} are end-to-end encrypted, so it opens once ${who}'s computer has shared the key with your account.`,
      ],
      { label: "Open Cilica", url },
      "If you weren't expecting this, you can ignore this email.",
    );
  }

  /**
   * Tells someone their notes were cleared because they chose Start over. Sent every time, so
   * someone who didn't do it finds out and can secure the account.
   */
  async notesCleared(to: string, resetUrl: string): Promise<Email> {
    const name = await this.serverName();
    return actionEmail(
      to,
      `Your ${name} notes were cleared`,
      [
        `Someone signed in to your ${name} account and chose Start over. Your notes, encryption keys and devices were deleted. Your account, password and plan are still yours.`,
        "If this wasn't you, choose a new password now and turn on two-factor sign-in. The notes can't be brought back.",
      ],
      { label: "Choose a new password", url: resetUrl },
      "You got this email because it's sent whenever an account's notes are cleared.",
    );
  }

  /**
   * Tells an admin their account got its first passkey, or turned two-factor on. Whoever holds only
   * the password (a reset through the mailbox, a guess) could add one to reach the dashboard, so
   * the person hears about it and knows what to do if it wasn't them. Says what and when, nothing
   * more.
   */
  async signInFactorAdded(
    to: string,
    factor: "passkey" | "two-factor",
    at: Date,
    resetUrl: string,
  ): Promise<Email> {
    const name = await this.serverName();
    const what =
      factor === "passkey"
        ? {
            subject: `A passkey was added to your ${name} account`,
            done: `A passkey was added to your ${name} admin account on ${at.toUTCString()}.`,
            undo: "remove the passkey you don't recognise in the Cilica app, or ask another admin of this server to suspend your account until you can",
          }
        : {
            subject: `Two-factor sign-in was turned on for your ${name} account`,
            done: `Two-factor sign-in was turned on for your ${name} admin account on ${at.toUTCString()}.`,
            undo: "ask another admin of this server to turn off two-factor for your account, so you can set it up again yourself",
          };
    return actionEmail(
      to,
      what.subject,
      [
        what.done,
        "If this was you, there's nothing to do.",
        `If it wasn't, someone else has your password. Choose a new password now, which signs everyone out, then ${what.undo}.`,
      ],
      { label: "Choose a new password", url: resetUrl },
      "You got this email because it's sent whenever an admin account adds its first passkey or turns on two-factor sign-in.",
    );
  }

  /** Invites someone to create an account on this server. */
  async invite(to: string, url: string, inviter?: string): Promise<Email> {
    const name = await this.serverName();
    const who = inviter ? `${inviter} invited you` : "You've been invited";
    return actionEmail(
      to,
      `${who} to ${name}`,
      [`${who} to create an account on ${name}.`],
      { label: "Create your account", url },
      "If you weren't expecting this, you can ignore this email.",
    );
  }
}
