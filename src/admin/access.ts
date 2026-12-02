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
  | "home"
  | "people"
  | "organizations"
  | "moderation"
  | "plans"
  | "services"
  | "developers"
  | "settings"
  | "insights"
  | "activity"
  | "system";

/**
 * The sidebar groups, by what the person came to do. Configure is set up once, so it sits at the
 * sidebar's foot beside the admin, without a heading.
 */
export type PageGroup = "Manage" | "Monitor" | "Configure";

/**
 * One page: where it lives, what it's called, its sidebar group (none for Home, which stands on
 * its own above the groups) and which scopes open it (any one is enough).
 */
export interface PageDefinition {
  id: PageId;
  path: string;
  title: string;
  group?: PageGroup;
  scopes: readonly Scope[];
}

/** The pages in sidebar order (design system: Navigation). */
export const PAGES: readonly PageDefinition[] = [
  {
    id: "home",
    path: "/admin",
    title: "Home",
    scopes: ["accounts:read"],
  },
  {
    id: "people",
    path: "/admin/people",
    title: "People",
    group: "Manage",
    scopes: ["accounts:read"],
  },
  {
    id: "organizations",
    path: "/admin/organisations",
    title: "Organisations",
    group: "Manage",
    scopes: ["organizations:read"],
  },
  {
    id: "moderation",
    path: "/admin/moderation",
    title: "Moderation",
    group: "Manage",
    scopes: ["sharing:read"],
  },
  {
    id: "plans",
    path: "/admin/plans",
    title: "Plans",
    group: "Manage",
    scopes: ["plans:read"],
  },
  {
    id: "insights",
    path: "/admin/insights",
    title: "Insights",
    group: "Monitor",
    scopes: ["usage:read"],
  },
  {
    id: "activity",
    path: "/admin/activity",
    title: "Activity",
    group: "Monitor",
    scopes: ["audit:read", "jobs:read"],
  },
  {
    id: "system",
    path: "/admin/system",
    title: "System",
    group: "Monitor",
    scopes: ["settings:read"],
  },
  {
    id: "services",
    path: "/admin/services",
    title: "Services",
    group: "Configure",
    scopes: ["settings:read"],
  },
  {
    id: "developers",
    path: "/admin/developers",
    title: "Developers",
    group: "Configure",
    scopes: ["service-accounts:manage", "webhooks:manage"],
  },
  {
    id: "settings",
    path: "/admin/settings",
    title: "Settings",
    group: "Configure",
    scopes: ["settings:read", "admins:manage"],
  },
];

/**
 * Where pages used to live, so old bookmarks still land: each old path and the path that replaced
 * it (an object id after it carries over).
 */
export const MOVED_PATHS: Readonly<Record<string, string>> = {
  "/admin/accounts": "/admin/people",
  "/admin/sharing": "/admin/moderation",
  "/admin/integrations": "/admin/developers",
  "/admin/usage": "/admin/insights",
  "/admin/audit": "/admin/activity",
  "/admin/jobs": "/admin/activity#jobs",
  "/admin/admins": "/admin/settings#team",
};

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
