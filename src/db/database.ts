import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { drizzle, type BunSQLDatabase } from "drizzle-orm/bun-sql";
import { migrate } from "drizzle-orm/bun-sql/migrator";
import type { Config } from "../config.ts";
import type { Logger } from "../logger.ts";
import { MIGRATION_FILES } from "./migrations.gen.ts";
import * as schema from "./schema/index.ts";

/** The Drizzle database type used across the server. */
export type Db = BunSQLDatabase<typeof schema>;

/** Lock id for migrations, so only one node migrates when many start at once. */
const MIGRATION_LOCK = 0x63696c6963610001n;

/**
 * Owns the PostgreSQL connections: a primary for writes and consistent reads, and an optional
 * read replica for reads that may be slightly stale (capabilities, plan definitions, usage
 * displays). Without a replica, `reader` is the primary.
 *
 * Connections use `Bun.sql`. Statements time out so one slow query can't hold a pool slot forever.
 */
export class Database {
  readonly primary: Db;
  readonly reader: Db;
  private readonly clients: SQL[];

  private constructor(primaryClient: SQL, replicaClient: SQL | undefined) {
    this.primary = drizzle({
      client: primaryClient,
      schema,
      casing: "snake_case",
    });
    this.reader = replicaClient
      ? drizzle({ client: replicaClient, schema, casing: "snake_case" })
      : this.primary;
    this.clients = replicaClient
      ? [primaryClient, replicaClient]
      : [primaryClient];
  }

  /** Opens the pools described by the config. Nothing connects until the first query. */
  static open(config: Config): Database {
    // Shared pool settings for primary and replica
    const options = {
      max: config.env.DATABASE_POOL_SIZE,
      idleTimeout: 30,
      connectionTimeout: 10,
      // Every statement gets a ceiling; long jobs set their own with SET LOCAL
      connection: {
        statement_timeout: "15000",
        application_name: "cilica-server",
      },
    };

    // Primary always, replica only if configured
    const primary = new SQL(config.env.DATABASE_URL, options);
    const replica = config.env.DATABASE_REPLICA_URL
      ? new SQL(config.env.DATABASE_REPLICA_URL, options)
      : undefined;
    return new Database(primary, replica);
  }

  /** The raw `Bun.sql` client for the primary, for the few places that need it (the job queue). */
  get sql(): SQL {
    return this.clients[0]!;
  }

  /**
   * Applies pending migrations under a Postgres advisory lock, so when several nodes start at
   * once exactly one migrates and the rest wait, then find nothing to do.
   */
  async migrate(logger: Logger): Promise<void> {
    // Hold one connection for the whole run, since advisory locks belong to a session
    const connection = await this.sql.reserve();
    try {
      // Wait for any other node that's migrating
      await connection`SELECT pg_advisory_lock(${MIGRATION_LOCK})`;

      // Migrate through the same connection that holds the lock
      const db = drizzle({ client: connection, schema, casing: "snake_case" });
      await migrate(db, { migrationsFolder: await unpackMigrations() });
    } finally {
      // Release the lock and hand the connection back even if a migration failed
      await connection`SELECT pg_advisory_unlock(${MIGRATION_LOCK})`.catch(
        () => undefined,
      );
      connection.release();
    }
    logger.info("database migrations are up to date");
  }

  /** Checks the primary answers. Used by the readiness endpoint. */
  async ping(): Promise<boolean> {
    try {
      await this.sql`SELECT 1`;
      return true;
    } catch {
      return false;
    }
  }

  /** Closes every pool, waiting for queries in flight. */
  async close(): Promise<void> {
    await Promise.all(
      this.clients.map((client) => client.close({ timeout: 10 })),
    );
  }
}

/**
 * Copies the embedded migration files into a fresh temporary folder for drizzle's migrator, which
 * reads from disk. Embedding them is what lets a compiled single binary migrate its own database.
 */
async function unpackMigrations(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "cilica-migrations-"));
  await mkdir(join(folder, "meta"));
  for (const [name, path] of Object.entries(MIGRATION_FILES)) {
    await Bun.write(join(folder, name), Bun.file(path));
  }
  return folder;
}
