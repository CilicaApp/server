/**
 * The signed-in admin, shared by every page: who they are, what their role allows, and the
 * handful of things that change the whole dashboard (signing out, the sign-in ending).
 */
import { createContext, useContext } from "react";
import { Access } from "../access.ts";
import type { Me } from "./api.ts";

/** What every page can read about the signed-in admin. */
export interface AdminSession {
  me: Me;
  access: Access;
  /** Reads the admin again, after anything that changes their sign-in. */
  refresh(): Promise<void>;
  /** Signs out of this browser and shows the sign-in page. */
  signOut(): Promise<void>;
  /** Asks the admin to confirm it's them (passkey, or password and code). True once they have. */
  stepUp(): Promise<boolean>;
}

export const SessionContext = createContext<AdminSession | null>(null);

/** The signed-in admin. Only used inside the dashboard shell, which waits for them. */
export function useAdmin(): AdminSession {
  const session = useContext(SessionContext);
  if (!session) throw new Error("useAdmin outside SessionContext");
  return session;
}

/** Builds the session value for an admin. */
export function sessionFor(
  me: Me,
  actions: Omit<AdminSession, "me" | "access">,
): AdminSession {
  return { me, access: new Access(me.role), ...actions };
}
