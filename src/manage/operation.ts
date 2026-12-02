import type { z } from "zod";
import type { Actor } from "../audit/audit-log.ts";
import type { Services } from "../services.ts";
import type { Scope } from "./scopes.ts";

/** The validated inputs an operation receives. */
export interface OperationInput<P, Q, B> {
  params: P;
  query: Q;
  body: B;
}

/** What a handler gets: the services, who's acting, what they may do, and the validated input. */
export interface OperationContext<P, Q, B> {
  services: Services;
  actor: Actor;
  /** The caller's scopes, for operations that must not hand out more than the caller holds. */
  scopes: ReadonlySet<Scope>;
  input: OperationInput<P, Q, B>;
}

/**
 * One administrative action, defined once and served twice (plan §13, §14): by the management API
 * to API keys holding `scope`, and by the admin dashboard to admins whose role grants it. That's
 * what guarantees every dashboard action exists in the API and the other way round.
 */
export interface Operation<P = unknown, Q = unknown, B = unknown, R = unknown> {
  /** Stable id, used as the OpenAPI operationId, for example `accounts.list`. */
  id: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Path below the API root, with `:name` parameters. */
  path: string;
  summary: string;
  scope: Scope;
  /**
   * Destructive actions (deleting an account, rotating a secret). In the dashboard they need a
   * fresh sign-in; through the API they need an `Idempotency-Key`.
   */
  destructive?: boolean;
  params?: z.ZodType<P>;
  query?: z.ZodType<Q>;
  body?: z.ZodType<B>;
  /** Shape of a successful response, for the OpenAPI document. */
  response?: z.ZodType<R>;
  /** HTTP status for success. Defaults to 200, or 204 when the handler returns nothing. */
  status?: 200 | 201 | 202;
  handler(context: OperationContext<P, Q, B>): Promise<R>;
}

/** Defines an operation with its types inferred from its schemas. */
export function operation<
  P = Record<string, never>,
  Q = Record<string, never>,
  B = undefined,
  R = unknown,
>(definition: Operation<P, Q, B, R>): Operation<P, Q, B, R> {
  return definition;
}

/** Any operation, for lists. */
export type AnyOperation = Operation<any, any, any, any>;
