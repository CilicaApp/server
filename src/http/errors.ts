import type { ContentfulStatusCode } from "hono/utils/http-status";

/**
 * An error meant for the client. `code` is stable and machine-readable; `message` is written for
 * people: it says what went wrong and what to do next.
 */
export class HttpError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = "HttpError";
  }

  static badRequest(message: string, code = "bad_request"): HttpError {
    return new HttpError(400, code, message);
  }

  static unauthorized(message = "Sign in to continue."): HttpError {
    return new HttpError(401, "unauthorized", message);
  }

  static forbidden(message = "You don't have access to this."): HttpError {
    return new HttpError(403, "forbidden", message);
  }

  static notFound(
    message = "That doesn't exist, or you don't have access to it.",
  ): HttpError {
    return new HttpError(404, "not_found", message);
  }

  static conflict(message: string, code = "conflict"): HttpError {
    return new HttpError(409, code, message);
  }

  /** A 429 with `retry-after`, and a message saying what to do when the default is too vague. */
  static tooManyRequests(
    retryAfterSeconds: number,
    message = "Too many requests. Wait a moment and try again.",
  ): HttpError {
    return new HttpError(429, "rate_limited", message, {
      "retry-after": String(Math.ceil(retryAfterSeconds)),
    });
  }
}

/** The JSON shape of every error response. */
export interface ErrorBody {
  error: { code: string; message: string; requestId?: string };
}
