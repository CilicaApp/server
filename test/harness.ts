/**
 * Shared test set-up. Tests run against a real Postgres (`TEST_DATABASE_URL`, default
 * `postgres://localhost/cilica_test`), rebuilt from migrations once per test process.
 */
import { SQL } from "bun";
import { Config } from "../src/config.ts";
import { HttpApp } from "../src/http/app.ts";
import { Logger } from "../src/logger.ts";
import { Services } from "../src/services.ts";

/** Database URL for tests. */
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://localhost/cilica_test";

/** Public URL the test server pretends to have. */
export const TEST_ORIGIN = "http://localhost:8080";

/** A fixed test master key (never used outside tests). */
const TEST_MASTER_KEY = Buffer.alloc(32, 7).toString("base64");

let reset: Promise<void> | undefined;

/** Drops and recreates the test schema once per process, then applies migrations. */
async function resetDatabase(): Promise<void> {
  const sql = new SQL(TEST_DATABASE_URL);
  await sql.unsafe(
    "DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS drizzle CASCADE; CREATE SCHEMA public;",
  );
  await sql.close();
}

/** Builds a full set of services and an HTTP app against the test database. */
export async function createTestServer(env: Record<string, string> = {}) {
  // Reset the database the first time any test asks for a server
  reset ??= resetDatabase();
  await reset;

  const config = Config.load({
    NODE_ENV: "test",
    CILICA_PUBLIC_URL: TEST_ORIGIN,
    CILICA_MASTER_KEY: TEST_MASTER_KEY,
    DATABASE_URL: TEST_DATABASE_URL,
    DATABASE_POOL_SIZE: "5",
    CILICA_LOG_LEVEL: "error",
    ...env,
  });
  const services = await Services.create(config);
  await services.db.migrate(
    new Logger({ level: "error", sink: () => undefined }),
  );
  const app = new HttpApp(services);

  /** Sends a request through the app as a client on the server's own origin would. */
  const request = (
    path: string,
    init: RequestInit & { json?: unknown } = {},
  ) => {
    const headers = new Headers(init.headers);
    headers.set("origin", TEST_ORIGIN);
    if (init.json !== undefined)
      headers.set("content-type", "application/json");
    return app.hono.fetch(
      new Request(`${TEST_ORIGIN}${path}`, {
        ...init,
        headers,
        body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
      }),
    );
  };

  return { services, app, request };
}

/** A unique email for one test. */
export function uniqueEmail(label = "person"): string {
  return `${label}-${Bun.randomUUIDv7().slice(-12)}@example.com`;
}

/** Reads a JSON response body loosely typed, for assertions. */
export async function body(response: Response): Promise<any> {
  return response.json();
}
