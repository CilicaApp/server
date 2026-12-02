/**
 * The shapes the admin API answers with, as the pages read them (JSON: dates are strings).
 * They mirror the operations in src/manage/operations/.
 */

// ---------- Overview and system ---------- //

export interface Overview {
  health: Array<{
    service:
      | "api"
      | "realtime"
      | "workers"
      | "database"
      | "storage"
      | "transcription"
      | "ai";
    status: "healthy" | "degraded" | "down" | "not_set_up";
    measure: string;
  }>;
  counts: { accounts: number; organizations: number; devices: number };
  storageBytes: number;
  connections: number | null;
  signUps: Array<{ start: string; count: number }>;
  jobs: { due: number; overdue: number; failed: number };
  failingDeliveries: number;
  setUp: { email: boolean; transcription: boolean; ai: boolean };
}

export interface SystemInfo {
  version: string;
  protocol: { current: number; oldest: number };
  runtime: string;
  node: {
    roles: string[];
    clustered: boolean;
    replica: boolean;
    uptimeSeconds: number;
  };
  database: {
    ok: boolean;
    latencyMs: number;
    migrationsApplied: number;
    migrationsKnown: number;
  };
  storage: "disk" | "s3";
  publicUrl: string;
  dashboard: { port: number; origin: string };
  people: number;
}

// ---------- Accounts ---------- //

export interface AccountRow {
  id: string;
  email: string;
  name: string;
  role: string | null;
  emailVerified: boolean;
  suspended: boolean | null;
  suspendedReason: string | null;
  twoFactorEnabled: boolean | null;
  createdAt: string;
}

export interface AccountDetail {
  id: string;
  email: string;
  name: string;
  role: string;
  emailVerified: boolean;
  twoFactorEnabled: boolean;
  suspended: boolean;
  suspendedReason: string | null;
  createdAt: string;
  devices: number;
  sessions: number;
  passkeys: number;
  passkeyUnlocks: number;
  hasPassword: boolean;
  organizations: Array<{ id: string; name: string; role: string }>;
  entitlements: Effective;
  storageBytes: number;
}

/** What an account can use as a result of its plans. */
export interface Effective {
  plan: { id: string; name: string };
  addons: Array<{ id: string; name: string }>;
  features: Partial<Record<FeatureKey, boolean>>;
  quotas: Partial<Record<QuotaKey, number>>;
  state: "active" | "grace" | "lapsed";
  validUntil: string | null;
}

export interface Device {
  id: string;
  name: string;
  platform: string;
  createdAt: string;
  lastSeenAt: string;
}

export interface SessionRow {
  id: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  ipAddress: string | null;
  userAgent: string | null;
}

export interface AccountUsage {
  period: { key: string; start: string; end: string };
  aiCredits: number;
  transcriptionSeconds: number;
  storageBytes: number;
}

// ---------- Plans ---------- //

export type FeatureKey =
  | "sync"
  | "backup"
  | "webEditor"
  | "sharing"
  | "linkSharing"
  | "collaboration"
  | "transcription"
  | "ai"
  | "remoteTasks";
export type QuotaKey =
  | "storageBytes"
  | "transcriptionSecondsPerMonth"
  | "aiCreditsPerMonth"
  | "seats"
  | "remoteTasks";

export interface Plan {
  id: string;
  name: string;
  description: string;
  features: Partial<Record<FeatureKey, boolean>>;
  quotas: Partial<Record<QuotaKey, number>>;
  addon: boolean;
  isDefault: boolean;
  archivedAt: string | null;
  createdAt: string;
}

export interface Entitlement {
  id: string;
  subjectType: "user" | "organization";
  subjectId: string;
  planId: string;
  overrides: {
    features?: Partial<Record<FeatureKey, boolean>>;
    quotas?: Partial<Record<QuotaKey, number>>;
  };
  validUntil: string | null;
  graceDays: number;
  source: string;
  externalRef: string | null;
}

// ---------- Organisations ---------- //

export interface OrganizationRow {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
}

export interface OrganizationDetail extends OrganizationRow {
  members: Array<{
    id: string;
    userId: string;
    role: string;
    email: string;
    name: string;
    createdAt: string;
  }>;
  entitlements: Effective;
}

// ---------- Usage and jobs ---------- //

export interface UsageSummary {
  period: { key: string; start: string; end: string };
  days: Array<{ day: string; aiCredits: number; transcriptionSeconds: number }>;
  accounts: Array<{
    accountId: string;
    email: string;
    aiCredits: number;
    transcriptionSeconds: number;
  }>;
}

export interface Queues {
  queues: Array<{
    queue: string;
    due: number;
    scheduled: number;
    running: number;
    oldestDueAt: string | null;
    failed: number;
  }>;
  schedules: Array<{
    name: string;
    cron: string;
    queue: string;
    nextRunAt: string;
  }>;
}

export interface FailedJob {
  id: string;
  queue: string;
  attempts: number;
  lastError: string | null;
  failedAt: string;
}

// ---------- Integrations ---------- //

export interface ApiKey {
  id: string;
  serviceAccountId: string;
  prefix: string;
  scopes: string[];
  allowedIps: string[];
  requireSignature: boolean;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  revokedAt: string | null;
}

export interface ServiceAccount {
  id: string;
  name: string;
  description: string | null;
  createdAt: string;
  disabledAt: string | null;
  keys: ApiKey[];
}

export interface Webhook {
  id: string;
  url: string;
  events: string[];
  description: string;
  createdAt: string;
  disabledAt: string | null;
}

export interface Delivery {
  id: string;
  eventId: string;
  eventType: string;
  status: "pending" | "succeeded" | "failed";
  attempts: number;
  lastStatus: number | null;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

// ---------- Settings and providers ---------- //

export interface SettingView {
  key: string;
  description: string;
  secret: boolean;
  value: unknown;
  lockedBy?: string;
}

/** What the last web editor install or check came to (`WebEditorResult` on the server). */
export interface WebEditorResult {
  kind: "install" | "check";
  outcome: "installed" | "updated" | "up_to_date" | "failed";
  version?: string;
  message?: string;
  at: string;
}

/** Where the web editor stands (`GET /api/admin/web-editor`, `WebEditorStatus` on the server). */
export interface WebEditorStatus {
  source: "folder" | "releases";
  enabled: boolean;
  enabledLockedBy?: string;
  autoUpdate: boolean;
  autoUpdateLockedBy?: string;
  installed: { version: string; installedAt: string | null } | null;
  checkedAt: string | null;
  latestVersion: string | null;
  working: { task: "install" | "check" | "waiting"; since: string } | null;
  result: WebEditorResult | null;
}

export interface AiProvider {
  id: string;
  kind: "anthropic" | "openai_compat" | "ollama";
  name: string;
  baseUrl: string;
  enabled: boolean;
  createdAt: string;
  hasKey: boolean;
  keyLast4: string | null;
}

export interface AiModel {
  id: string;
  providerId: string;
  upstreamModel: string;
  displayName: string;
  inputCreditsPerMTok: number;
  outputCreditsPerMTok: number;
  contextWindow: number | null;
  enabled: boolean;
  sortOrder: number;
}

export interface TranscriptionProvider {
  id: string;
  kind: "soniox" | "deepgram" | "assemblyai" | "openai" | "openai_compat";
  name: string;
  baseUrl: string | null;
  model: string | null;
  enabled: boolean;
  isDefault: boolean;
  creditsPerHour: number | null;
  maxConcurrent: number | null;
  createdAt: string;
  hasKey: boolean;
  keyLast4: string | null;
  transport: string;
}

// ---------- Audit and admins ---------- //

export interface AuditEvent {
  id: string;
  at: string;
  actorType: "user" | "service" | "system";
  actorId: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  ip: string | null;
  requestId: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

export interface AdminRow {
  id: string;
  email: string;
  name: string;
  role: string | null;
  twoFactorEnabled: boolean | null;
}

// ---------- Remote tasks ---------- //

export interface RemoteTasksOverview {
  enabled: boolean;
  offered: boolean;
  concurrency: number;
  maxRunMinutes: number;
  tasks: { total: number; waitingForOwner: number; pausedByPlan: number };
  last24h: {
    queued: number;
    running: number;
    succeeded: number;
    failed: number;
  };
  runner: { id: string; keyId: string; createdAt: string } | null;
  nodes: Array<{
    id: string;
    version: string | null;
    problem: string | null;
    running: number;
    seenAt: string;
    healthy: boolean;
  }>;
}

export interface RemoteRun {
  id: string;
  taskId: string;
  userId: string;
  email: string | null;
  status: "queued" | "running" | "succeeded" | "failed";
  scheduledFor: string;
  startedAt: string | null;
  finishedAt: string | null;
  errorCode: string | null;
  attempts: number;
  delivered: boolean;
}

// ---------- Sharing ---------- //

/** A shared link's role: 1 is "Can view", 2 is "Can edit". */
export type LinkRole = 1 | 2;

export interface SharingOverview {
  sharedSpaces: number;
  members: number;
  linksOn: number;
  guests: number;
}

export interface SharedSpaceRow {
  id: string;
  ownerId: string;
  ownerEmail: string;
  epoch: number;
  createdAt: string;
  members: number;
  /** Stored size. Postgres `bigint`, so it can arrive as a string. */
  bytes: number | string;
  linkId: string | null;
  linkRole: LinkRole | null;
}

export interface SharedLinkRow {
  id: string;
  spaceId: string;
  role: LinkRole;
  createdAt: string;
  disabledAt: string | null;
  disabledReason: "owner" | "moderation" | null;
  ownerId: string;
  ownerEmail: string;
  guests: number;
}
