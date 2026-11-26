import nodemailer from "nodemailer";
import type { Logger } from "../logger.ts";
import type { Settings } from "../settings/settings.ts";

/** One email ready to send. */
export interface Email {
  to: string;
  subject: string;
  /** Plain-text body. Always present, so every client can read the email. */
  text: string;
  /** Optional HTML version of the same content. */
  html?: string;
}

/** Raised when an email couldn't be handed to the transport. */
export class EmailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmailError";
  }
}

/**
 * Sends email through whichever transport the admin set up: SMTP, Resend or Postmark (both over
 * `fetch`), or `log`, which only records that an email would have gone out (with no content), so
 * a fresh self-hosted server works before email is configured.
 *
 * Settings are read on every send, so a change in the dashboard applies at once.
 */
export class Mailer {
  constructor(
    private readonly settings: Settings,
    private readonly logger: Logger,
    /** Print unsent emails to the console. Only ever true when NODE_ENV is development. */
    private readonly printInDevelopment = false,
  ) {}

  /** Sends one email or throws an `EmailError` that says what to fix. */
  async send(email: Email): Promise<void> {
    const transport = await this.settings.get("email.transport");
    const from =
      (await this.settings.get("email.from")) ||
      `${await this.settings.get("server.name")} <no-reply@localhost>`;

    switch (transport) {
      // Nothing configured yet: note it without the content
      case "log":
        // In development only, print the email so links can be followed without a mail server
        if (this.printInDevelopment) {
          console.log(
            `\n--- Email to ${email.to}: ${email.subject} ---\n${email.text}\n---\n`,
          );
          return;
        }
        this.logger.warn(
          "email not sent because no email transport is set up",
          { to: email.to, subject: email.subject },
        );
        return;

      // SMTP through nodemailer
      case "smtp": {
        const url = await this.settings.get("email.smtpUrl");
        if (!url)
          throw new EmailError(
            "Email is set to SMTP but no SMTP server is set. Add one in Settings.",
          );
        // Implicit TLS for smtps://, and STARTTLS is mandatory for smtp:// so credentials never go in the clear
        const smtp = nodemailer.createTransport({
          url,
          requireTLS: !url.startsWith("smtps:"),
        });
        await smtp.sendMail({ from, ...email }).catch((error: Error) => {
          throw new EmailError(
            `The SMTP server refused the email: ${error.message}`,
          );
        });
        return;
      }

      // HTTP providers
      case "resend":
        return this.post("https://api.resend.com/emails", {
          from,
          to: [email.to],
          subject: email.subject,
          text: email.text,
          html: email.html,
        });
      case "postmark":
        return this.post("https://api.postmarkapp.com/email", {
          From: from,
          To: email.to,
          Subject: email.subject,
          TextBody: email.text,
          HtmlBody: email.html,
          MessageStream: "outbound",
        });
    }
  }

  /** Posts to an HTTP email provider with the configured API key. */
  private async post(url: string, body: unknown): Promise<void> {
    const apiKey = await this.settings.get("email.apiKey");
    if (!apiKey)
      throw new EmailError("No email API key is set. Add one in Settings.");

    // Postmark and Resend take the key in different headers
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    if (url.includes("postmark")) headers["X-Postmark-Server-Token"] = apiKey;
    else headers.authorization = `Bearer ${apiKey}`;

    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new EmailError(
        `The email provider refused the email (HTTP ${response.status}). Check the API key and From address.`,
      );
    }
  }
}
