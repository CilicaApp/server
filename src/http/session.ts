import { createMiddleware } from "hono/factory";
import type { Auth } from "../auth/auth.ts";
import {
  type SignInMethod,
  signedInAtOf,
  signInMethodOf,
} from "../auth/sign-in-method.ts";
import type { AppEnv } from "./app.ts";
import { HttpError } from "./errors.ts";

/** The signed-in person, as resolved from a bearer token or session cookie. */
export type SessionUser = NonNullable<
  Awaited<ReturnType<Auth["api"]["getSession"]>>
>["user"];

/** Request variables available after `requireSession`. */
export interface SessionEnv extends AppEnv {
  Variables: AppEnv["Variables"] & {
    user: SessionUser;
    sessionId: string;
    /**
     * When this session signed in, for actions that need a recent sign-in. A session the desktop
     * app was handed keeps the sign-in time of the one that handed it over.
     */
    signedInAt: Date;
    /** How this session signed in, for actions that need more than a password. */
    signInMethod: SignInMethod;
  };
}

/**
 * Requires a signed-in person. Accepts the desktop app's bearer token or the browser's session
 * cookie, both checked by Better Auth (which also refuses suspended accounts).
 */
export function requireSession(auth: Auth) {
  return createMiddleware<SessionEnv>(async (c, next) => {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) throw HttpError.unauthorized();
    c.set("user", session.user);
    c.set("sessionId", session.session.id);
    c.set("signedInAt", signedInAtOf(session.session));
    c.set("signInMethod", signInMethodOf(session.session.signInMethod));
    await next();
  });
}
