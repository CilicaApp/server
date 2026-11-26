import type { AdminRole } from "../auth/roles.ts";

/**
 * Everything the management API and the admin dashboard can do, as scopes (plan §14). An API key
 * holds some of these; an admin's role grants a fixed set.
 */
export const SCOPES = [
  "accounts:read",
  "accounts:write",
  "organizations:read",
  "organizations:write",
  "plans:read",
  "plans:write",
  "entitlements:read",
  "entitlements:write",
  "usage:read",
  "sharing:read",
  "sharing:moderate",
  "webhooks:manage",
  "service-accounts:manage",
  "settings:read",
  "settings:write",
  "audit:read",
  "jobs:read",
  "jobs:write",
  "admins:manage",
] as const;

export type Scope = (typeof SCOPES)[number];

/** Scopes that only reads need. */
const READS = SCOPES.filter((scope) => scope.endsWith(":read"));

/**
 * What each admin role may do (plan §13). Support is read-only and can't change plans; billing
 * handles plans, entitlements and usage and nothing else; only owners manage other admins.
 */
export const ROLE_SCOPES: Record<AdminRole, readonly Scope[]> = {
  owner: SCOPES,
  admin: SCOPES.filter((scope) => scope !== "admins:manage"),
  support: READS,
  billing: [
    "accounts:read",
    "organizations:read",
    "plans:read",
    "plans:write",
    "entitlements:read",
    "entitlements:write",
    "usage:read",
  ],
};
