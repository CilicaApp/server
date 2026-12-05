import { sql } from "drizzle-orm";
import type { Db } from "./database.ts";

/**
 * Takes a Postgres advisory lock on `key` for the rest of the transaction `tx`, so whoever else
 * takes the same key waits until it commits or rolls back. Works across every node.
 */
export async function lockFor(tx: Db, key: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`,
  );
}

/**
 * Locks an id that devices and link guests share (clients read either as the same actor,
 * crypto.md §16), so registering a device and a guest with one id at once can't both succeed.
 */
export function lockActorId(tx: Db, id: string): Promise<void> {
  return lockFor(tx, `actor-id:${id}`);
}
