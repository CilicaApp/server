/**
 * Server admin roles (plan §13). `user` is everyone else. Kept apart from the Better Auth set-up so
 * the dashboard's browser code can share the list without pulling in server modules.
 */
export const ADMIN_ROLES = ["owner", "admin", "support", "billing"] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];
