/**
 * What each admin role sees in the dashboard (plan §13, design system: Role-hidden pages,
 * role-locked actions). Derived from `ROLE_SCOPES`, the same table the admin API enforces, so the
 * dashboard can never offer more than the server allows. Shared by the server's tests and the
 * dashboard's browser code; nothing here may import server-only modules.
 */
import type { AdminRole } from "../auth/roles.ts";
import { ROLE_SCOPES, type Scope } from "../manage/scopes.ts";

/** Every page in the dashboard, by id. */
export type PageId =
  | "overview"
  | "accounts"
  | "organizations"
  | "plans"
  | "usage"
  | "sharing"
  | "jobs"
  | "integrations"
  | "audit"
  | "system"
  | "settings"
  | "admins";

/** One page: where it lives, what it's called and which scopes open it (any one is enough). */
export interface PageDefinition {
  id: PageId;
  path: string;
  title: string;
  group: "People" | "Product" | "Operations" | "Server" | null;
  scopes: readonly Scope[];
}

/** The pages in sidebar order (design system: Navigation). */
export const PAGES: readonly PageDefinition[] = [
  {
    id: "overview",
    path: "/admin",
    title: "Overview",
    group: null,
    scopes: ["accounts:read"],
  },
  {
    id: "accounts",
    path: "/admin/accounts",
    title: "Accounts",
    group: "People",
    scopes: ["accounts:read"],
  },
  {
    id: "organizations",
    path: "/admin/organisations",
    title: "Organisations",
    group: "People",
    scopes: ["organizations:read"],
  },
  {
    id: "plans",
    path: "/admin/plans",
    title: "Plans",
    group: "Product",
    scopes: ["plans:read"],
  },
  {
    id: "usage",
    path: "/admin/usage",
    title: "Usage",
    group: "Product",
    scopes: ["usage:read"],
  },
  {
    id: "sharing",
    path: "/admin/sharing",
    title: "Sharing and reports",
    group: "Product",
    scopes: ["sharing:moderate"],
  },
  {
    id: "jobs",
    path: "/admin/jobs",
    title: "Jobs",
    group: "Operations",
    scopes: ["jobs:read"],
  },
  {
    id: "integrations",
    path: "/admin/integrations",
    title: "Integrations",
    group: "Operations",
    scopes: ["service-accounts:manage", "webhooks:manage"],
  },
  {
    id: "audit",
    path: "/admin/audit",
    title: "Audit log",
    group: "Operations",
    scopes: ["audit:read"],
  },
  {
    id: "system",
    path: "/admin/system",
    title: "System",
    group: "Operations",
    scopes: ["settings:read"],
  },
  {
    id: "settings",
    path: "/admin/settings",
    title: "Settings",
    group: "Server",
    scopes: ["settings:read"],
  },
  {
    id: "admins",
    path: "/admin/admins",
    title: "Admins and roles",
    group: "Server",
    scopes: ["admins:manage"],
  },
];

/** What a role may do and see. */
export class Access {
  private readonly scopes: ReadonlySet<Scope>;

  constructor(readonly role: AdminRole) {
    this.scopes = new Set(ROLE_SCOPES[role]);
  }

  /** Whether the role holds a scope. */
  can(scope: Scope): boolean {
    return this.scopes.has(scope);
  }

  /** The pages the role can open, in sidebar order. The others are left out entirely. */
  pages(): PageDefinition[] {
    return PAGES.filter((page) => page.scopes.some((scope) => this.can(scope)));
  }

  /** Whether the role can open a page. */
  opens(id: PageId): boolean {
    return this.pages().some((page) => page.id === id);
  }
}

/** Roles from least to most powerful, for naming who to ask about a locked action. */
const LEAST_FIRST: readonly AdminRole[] = [
  "support",
  "billing",
  "admin",
  "owner",
];

/** Names for roles, as the dashboard shows them. */
export const ROLE_NAMES: Record<AdminRole, string> = {
  owner: "Owner",
  admin: "Admin",
  support: "Support",
  billing: "Billing",
};

/**
 * The least powerful role that holds `scope`: the one to name on a locked action ("Change plan ·
 * Billing"), so the person knows who to ask.
 */
export function roleFor(scope: Scope): AdminRole {
  return (
    LEAST_FIRST.find((role) => ROLE_SCOPES[role].includes(scope)) ?? "owner"
  );
}

/** Every role that holds `scope`, least powerful first, for tooltips ("Only Billing and Admin…"). */
export function rolesWith(scope: Scope): AdminRole[] {
  return LEAST_FIRST.filter((role) => ROLE_SCOPES[role].includes(scope));
}
