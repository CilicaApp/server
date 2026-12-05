import { and, eq, lt } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { Actor } from "../audit/audit-log.ts";
import { SERVER_VERSION } from "../capabilities/capabilities.ts";
import { ADMIN_ROLES, type AdminRole } from "../auth/auth.ts";
import {
  isStrongSignIn,
  signedInAtOf,
  signInMethodOf,
} from "../auth/sign-in-method.ts";
import { sha256Hex } from "../crypto/secret-box.ts";
import { idempotencyRecord } from "../db/schema/index.ts";
import type { AppEnv } from "../http/app.ts";
import { ClientAddress } from "../http/client-ip.ts";
import { HttpError } from "../http/errors.ts";
import type { Services } from "../services.ts";
import type { AnyOperation } from "./operation.ts";
import { ROLE_SCOPES, type Scope } from "./scopes.ts";

/** How long a dashboard sign-in lasts before the admin must sign in again. */
const ADMIN_SESSION_MS = 12 * 60 * 60 * 1000;

/** How recent a dashboard sign-in must be for destructive actions. */
const STEP_UP_MS = 5 * 60 * 1000;

/** How long idempotent responses are kept. */
const IDEMPOTENCY_MS = 24 * 60 * 60 * 1000;

/** Who's calling and what they may do, resolved by one of the two front doors. */
interface Caller {
  actor: Actor;
  scopes: ReadonlySet<Scope>;
  /** When the caller's sign-in happened, for the dashboard's fresh-sign-in rule. */
  signedInAt?: Date;
}

/** Request variables for operation routes. */
interface ManageEnv extends AppEnv {
  Variables: AppEnv["Variables"] & { caller: Caller; rawBody: Uint8Array };
}

/**
 * Serves administrative operations through two front doors:
 *
 * - **Management API** (`/api/manage/v1`): API keys with scopes, optional request signing and IP
 *   allow-lists, idempotency keys on writes, and an OpenAPI document.
 * - **Admin API** (`/api/admin`), used by the dashboard: a signed-in admin whose role grants the
 *   scope, whose session signed in with a passkey or two-factor in the last 12 hours, and a fresh
 *   sign-in for destructive actions. Its writes must come from the dashboard's own origin.
 *
 * Both run the same handlers, so the dashboard and the API can never drift apart.
 */
export class ManagementRouter {
  constructor(
    private readonly services: Services,
    private readonly operations: AnyOperation[],
  ) {}

  /** The management API for service accounts. */
  apiKeyRoutes(): Hono<AppEnv> {
    const routes = new Hono<ManageEnv>();
    const { apiKeys, config } = this.services;
    const addresses = ClientAddress.fromConfig(config);

    // The OpenAPI document is public, so integrators can read it before they have a key
    routes.get("/openapi.json", (c) => c.json(this.openApi()));

    // Resolve the API key, check address and signature
    routes.use("*", async (c, next) => {
      const header = c.req.header("authorization") ?? "";
      if (!header.startsWith("Bearer "))
        throw HttpError.unauthorized(
          "Send an API key as `Authorization: Bearer cilica_…`.",
        );
      const ip = addresses.of(c);
      const caller = await apiKeys.verify(header.slice(7).trim(), ip);
      const raw = new Uint8Array(await c.req.arrayBuffer());
      const url = new URL(c.req.url);
      apiKeys.verifySignature(caller, {
        method: c.req.method,
        pathWithQuery: url.pathname + url.search,
        body: raw,
        timestamp: c.req.header("x-cilica-timestamp"),
        signature: c.req.header("x-cilica-signature"),
      });
      c.set("rawBody", raw);
      c.set("caller", {
        actor: {
          type: "service",
          id: caller.serviceAccountId,
          ip,
          requestId: c.get("requestId"),
        },
        scopes: caller.scopes,
      });
      await next();
    });

    this.mount(routes, "api");
    return routes as unknown as Hono<AppEnv>;
  }

  /** The same operations for the admin dashboard, behind an admin sign-in. */
  adminRoutes(): Hono<AppEnv> {
    const routes = new Hono<ManageEnv>();
    const { config } = this.services;
    const addresses = ClientAddress.fromConfig(config);

    // Writes must come from the dashboard's own pages, as defence in depth beside SameSite cookies
    const origins = new Set([
      config.publicUrl.origin,
      config.adminOrigin?.origin ?? config.publicUrl.origin,
    ]);
    routes.use("*", async (c, next) => {
      if (c.req.method !== "GET" && !origins.has(c.req.header("origin") ?? ""))
        throw HttpError.forbidden(
          "This request didn't come from the dashboard. Reload the dashboard and try again.",
        );
      await next();
    });

    // Who's signed in, for the dashboard itself. It answers before the strong sign-in check, so an
    // admin without a passkey or two-factor learns that they need one
    routes.get("/me", async (c) => {
      const admin = await this.adminSession(c.req.raw.headers);
      const at = admin.signedInAt.getTime();
      return c.json({
        id: admin.userId,
        email: admin.email,
        name: admin.name,
        role: admin.role,
        scopes: ROLE_SCOPES[admin.role],
        signedInAt: admin.signedInAt.toISOString(),
        signInMethod: admin.signInMethod,
        expiresAt: new Date(at + ADMIN_SESSION_MS).toISOString(),
        freshUntil: new Date(at + STEP_UP_MS).toISOString(),
        signIn: admin.signIn,
        serverName: await this.services.settings.get("server.name"),
        serverVersion: SERVER_VERSION,
        publicUrl: this.services.config.publicUrl.origin,
      });
    });

    // Signed in, as an admin, recently, and this session with a passkey or two-factor: what the
    // account has set up isn't enough, since a reset password signs in with only that. An admin
    // who has one but signed in without it confirms it's them (the dashboard's step-up)
    routes.use("*", async (c, next) => {
      const admin = await this.adminSession(c.req.raw.headers);
      if (!isStrongSignIn(admin.signInMethod)) {
        if (admin.signIn.passkeys === 0 && !admin.signIn.twoFactor)
          throw new HttpError(
            403,
            "strong_sign_in_required",
            "Set up a passkey or two-factor sign-in before using the dashboard.",
          );
        throw new HttpError(
          403,
          "step_up_required",
          "Confirm it's you with your passkey or two-factor code to use the dashboard.",
        );
      }

      c.set("rawBody", new Uint8Array(await c.req.arrayBuffer()));
      c.set("caller", {
        actor: {
          type: "user",
          id: admin.userId,
          ip: addresses.of(c),
          requestId: c.get("requestId"),
        },
        scopes: new Set(ROLE_SCOPES[admin.role]),
        signedInAt: admin.signedInAt,
      });
      await next();
    });

    this.mount(routes, "admin");
    return routes as unknown as Hono<AppEnv>;
  }

  /**
   * The signed-in admin behind a dashboard request: who they are, their role, when and how this
   * session signed in, and how the account can sign in. Throws unless they're an admin who signed
   * in within 12 hours.
   */
  private async adminSession(headers: Headers) {
    const session = await this.services.auth.api.getSession({ headers });
    if (!session)
      throw HttpError.unauthorized("Sign in to the dashboard to continue.");
    const role = session.user.role as AdminRole | undefined;
    if (!role || !ADMIN_ROLES.includes(role))
      throw HttpError.forbidden("This account isn't an admin of this server.");
    const signedInAt = signedInAtOf(session.session);
    if (Date.now() - signedInAt.getTime() > ADMIN_SESSION_MS)
      throw new HttpError(
        401,
        "admin_session_expired",
        "Your dashboard sign-in has expired. Sign in again.",
      );
    return {
      userId: session.user.id,
      email: session.user.email,
      name: session.user.name,
      role,
      signedInAt,
      signInMethod: signInMethodOf(session.session.signInMethod),
      signIn: await this.signInMethods(
        session.user.id,
        session.user.twoFactorEnabled ?? false,
      ),
    };
  }

  // ---------- Serving operations ---------- //

  /** Registers every operation on `routes` with scope checks, input validation and idempotency. */
  private mount(routes: Hono<ManageEnv>, door: "api" | "admin"): void {
    for (const op of this.operations) {
      routes.on(op.method, op.path, async (c) => {
        const caller = c.get("caller");

        // Scope, then the dashboard's fresh sign-in rule for destructive actions
        if (!caller.scopes.has(op.scope))
          throw HttpError.forbidden(`This needs the ${op.scope} permission.`);
        if (
          door === "admin" &&
          op.destructive &&
          caller.signedInAt &&
          Date.now() - caller.signedInAt.getTime() > STEP_UP_MS
        ) {
          throw new HttpError(
            403,
            "step_up_required",
            "Confirm it's you to continue. Sign in again with your passkey or password.",
          );
        }

        // Validate input
        const raw = c.get("rawBody");
        const input = {
          params: parse(op.params, c.req.param(), "address"),
          query: parse(op.query, c.req.query(), "query"),
          body: parse(
            op.body,
            raw.byteLength > 0 ? readJson(raw) : undefined,
            "body",
          ),
        };

        // Writes with an Idempotency-Key replay their first response
        const idempotencyKey =
          op.method !== "GET" ? c.req.header("idempotency-key") : undefined;
        if (door === "api" && op.destructive && !idempotencyKey)
          throw HttpError.badRequest(
            "Send an Idempotency-Key header with this request.",
          );
        const actorKey = `${caller.actor.type}:${caller.actor.id}`;
        const requestHash = sha256Hex(
          `${op.id}\n${c.req.path}\n${Buffer.from(raw).toString("base64")}`,
        );
        if (idempotencyKey) {
          const replay = await this.replay(
            actorKey,
            idempotencyKey,
            requestHash,
          );
          if (replay)
            return c.json(replay.response ?? null, replay.status as 200);
        }

        // Run it
        const result = await op.handler({
          services: this.services,
          actor: caller.actor,
          scopes: caller.scopes,
          input,
        });
        const status = result === undefined ? 204 : (op.status ?? 200);
        if (idempotencyKey)
          await this.remember(
            actorKey,
            idempotencyKey,
            requestHash,
            status,
            result,
          );
        return status === 204
          ? c.body(null, 204)
          : c.json(result as object, status);
      });
    }
  }

  /** The stored response for a repeated idempotency key, refusing a key reused for a different request. */
  private async replay(actor: string, key: string, requestHash: string) {
    const db = this.services.db.primary;
    await db
      .delete(idempotencyRecord)
      .where(
        lt(idempotencyRecord.createdAt, new Date(Date.now() - IDEMPOTENCY_MS)),
      );
    const [row] = await db
      .select()
      .from(idempotencyRecord)
      .where(
        and(eq(idempotencyRecord.actor, actor), eq(idempotencyRecord.key, key)),
      );
    if (!row) return null;
    if (row.requestHash !== requestHash)
      throw HttpError.conflict(
        "This Idempotency-Key was already used for a different request.",
        "idempotency_mismatch",
      );
    return row;
  }

  /** Stores a response for its idempotency key. */
  private async remember(
    actor: string,
    key: string,
    requestHash: string,
    status: number,
    response: unknown,
  ): Promise<void> {
    await this.services.db.primary
      .insert(idempotencyRecord)
      .values({
        actor,
        key,
        requestHash,
        status,
        response: (response ?? null) as object,
      })
      .onConflictDoNothing();
  }

  /** How an account can sign in: how many passkeys, whether two-factor is on, whether it has a password. */
  private async signInMethods(userId: string, twoFactor: boolean) {
    const ctx = await this.services.auth.$context;
    const [passkeys, passwords] = await Promise.all([
      ctx.adapter.count({
        model: "passkey",
        where: [{ field: "userId", value: userId }],
      }),
      ctx.adapter.count({
        model: "account",
        where: [
          { field: "userId", value: userId },
          { field: "providerId", value: "credential" },
        ],
      }),
    ]);
    return { passkeys, twoFactor, password: passwords > 0 };
  }

  // ---------- OpenAPI ---------- //

  /** The OpenAPI 3.1 document for the management API, built from the operations. */
  openApi(): object {
    const paths: Record<string, Record<string, object>> = {};
    for (const op of this.operations) {
      const path = op.path.replace(/:(\w+)/g, "{$1}");
      const parameters = [
        ...[...op.path.matchAll(/:(\w+)/g)].map((match) => ({
          name: match[1],
          in: "path",
          required: true,
          schema: { type: "string" },
        })),
        ...queryParameters(op.query),
        ...(op.method !== "GET"
          ? [
              {
                name: "Idempotency-Key",
                in: "header",
                required: op.destructive === true,
                schema: { type: "string", maxLength: 200 },
              },
            ]
          : []),
      ];
      paths[path] ??= {};
      paths[path][op.method.toLowerCase()] = {
        operationId: op.id,
        summary: op.summary,
        tags: [op.id.split(".")[0]],
        "x-cilica-scope": op.scope,
        parameters,
        ...(op.body
          ? {
              requestBody: {
                required: true,
                content: {
                  "application/json": {
                    schema: z.toJSONSchema(op.body, { io: "input" }),
                  },
                },
              },
            }
          : {}),
        responses: {
          [String(op.status ?? (op.response ? 200 : 204))]: op.response
            ? {
                description: "Success",
                content: {
                  "application/json": {
                    schema: z.toJSONSchema(op.response, {
                      io: "output",
                      unrepresentable: "any",
                    }),
                  },
                },
              }
            : { description: "Success" },
          default: {
            description: "Error",
            content: { "application/json": { schema: ERROR_SCHEMA } },
          },
        },
      };
    }
    return {
      openapi: "3.1.0",
      info: {
        title: "Cilica Server management API",
        version: "1",
        description:
          "Manage accounts, organisations, plans, entitlements, usage and webhooks. Nothing here can read content or keys: the server has neither.",
      },
      servers: [
        { url: new URL("/api/manage/v1", this.services.config.publicUrl).href },
      ],
      components: {
        securitySchemes: {
          apiKey: {
            type: "http",
            scheme: "bearer",
            description: "cilica_<prefix>.<secret>",
          },
        },
      },
      security: [{ apiKey: [] }],
      paths,
    };
  }
}

// ---------- Helpers ---------- //

/** The shape of every error response. */
const ERROR_SCHEMA = {
  type: "object",
  properties: {
    error: {
      type: "object",
      properties: {
        code: { type: "string" },
        message: { type: "string" },
        requestId: { type: "string" },
      },
      required: ["code", "message"],
    },
  },
};

/** Validates one part of the input, or throws a 400 naming the field. */
function parse<T>(
  schema: z.ZodType<T> | undefined,
  value: unknown,
  where: string,
): T {
  if (!schema) return (value ?? {}) as T;
  const result = schema.safeParse(value ?? {});
  if (!result.success) {
    const issue = result.error.issues[0];
    throw HttpError.badRequest(
      `${issue?.path.join(".") || where}: ${issue?.message ?? "isn't valid"}.`,
    );
  }
  return result.data;
}

/** Parses a JSON body, or throws a 400. */
function readJson(raw: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(raw));
  } catch {
    throw HttpError.badRequest("The body isn't valid JSON.");
  }
}

/** OpenAPI query parameters from an object schema. */
function queryParameters(schema: z.ZodType | undefined): object[] {
  if (!schema) return [];
  const json = z.toJSONSchema(schema, { io: "input" }) as {
    properties?: Record<string, object>;
    required?: string[];
  };
  return Object.entries(json.properties ?? {}).map(([name, property]) => ({
    name,
    in: "query",
    required: json.required?.includes(name) ?? false,
    schema: property,
  }));
}

/** For tests: the context type operation routes run with. */
export type ManageContext = Context<ManageEnv>;
