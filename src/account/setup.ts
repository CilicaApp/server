import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { SYSTEM } from "../audit/audit-log.ts";
import { randomToken, safeEqual, sha256Hex } from "../crypto/secret-box.ts";
import { serverSetting, user } from "../db/schema/index.ts";
import type { AppEnv } from "../http/app.ts";
import { HttpError } from "../http/errors.ts";
import type { Services } from "../services.ts";

/** Where the setup code's hash is kept until it's used. */
const CODE_KEY = "setup.code";

/** How long a setup code lasts. */
const CODE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * First-run setup (plan §13): a fresh server has no owner, so it prints a one-time setup code in
 * its log, and whoever can read the log creates the owner account with it. Once an owner exists,
 * setup is closed for good. `cilica-server setup-code` prints a new code if the old one was lost.
 *
 * Only a hash of the code is stored, so reading the database doesn't give it away.
 */
export class Setup {
  constructor(private readonly services: Services) {}

  /** Whether the server still needs its first owner. */
  async needed(): Promise<boolean> {
    const [owner] = await this.services.db.primary
      .select({ id: user.id })
      .from(user)
      .where(eq(user.role, "owner"))
      .limit(1);
    return owner === undefined;
  }

  /**
   * Makes a code if setup is needed and none is live (or `fresh` is set), and returns it.
   * Returns `null` when there's nothing to do, so only the node that made the code prints it.
   */
  async issueCode(fresh = false): Promise<string | null> {
    if (!(await this.needed())) return null;
    const db = this.services.db.primary;

    // Keep a live code unless asked for a new one
    const [current] = await db
      .select()
      .from(serverSetting)
      .where(eq(serverSetting.key, CODE_KEY));
    const live = current?.value as
      { hash: string; expiresAt: number } | undefined;
    if (live && live.expiresAt > Date.now() && !fresh) return null;

    // Twenty random bytes, grouped so it's easy to copy from a log
    const code = randomToken(20)
      .replace(/[-_]/g, "x")
      .match(/.{1,6}/g)!
      .join("-");
    await db
      .insert(serverSetting)
      .values({
        key: CODE_KEY,
        value: { hash: sha256Hex(code), expiresAt: Date.now() + CODE_TTL_MS },
      })
      .onConflictDoUpdate({
        target: serverSetting.key,
        set: {
          value: { hash: sha256Hex(code), expiresAt: Date.now() + CODE_TTL_MS },
          updatedAt: new Date(),
        },
      });
    return code;
  }

  /** Creates the owner if the code is right and setup is still open. */
  async complete(input: {
    code: string;
    email: string;
    name: string;
    password: string;
  }) {
    const refused = HttpError.forbidden(
      "That setup code isn't right or has expired. Run `cilica-server setup-code` for a new one.",
    );
    if (!(await this.needed()))
      throw HttpError.conflict(
        "This server is already set up. Sign in instead.",
        "already_set_up",
      );

    // Check the code in constant time
    const db = this.services.db.primary;
    const [row] = await db
      .select()
      .from(serverSetting)
      .where(eq(serverSetting.key, CODE_KEY));
    const live = row?.value as { hash: string; expiresAt: number } | undefined;
    if (
      !live ||
      live.expiresAt < Date.now() ||
      !safeEqual(live.hash, sha256Hex(input.code.trim()))
    )
      throw refused;

    // The page sends an OPAQUE registration; anything else is a password in the clear
    if (!(await this.services.passwords.stored(input.password)))
      throw HttpError.badRequest(
        "This setup page can't set passwords on this server. Reload it and try again.",
        "password_not_protected",
      );

    // Burn the code first, so two attempts racing with it can't both make an owner
    const burned = await db
      .delete(serverSetting)
      .where(eq(serverSetting.key, CODE_KEY))
      .returning();
    if (burned.length === 0) throw refused;
    try {
      const owner = await this.services.accounts.provision(
        {
          email: input.email,
          name: input.name,
          password: input.password,
          role: "owner",
        },
        SYSTEM,
      );
      return { id: owner.id, email: owner.email };
    } catch (error) {
      // Put the code back so the person can fix the problem and try again
      await db.insert(serverSetting).values(burned[0]!).onConflictDoNothing();
      throw error;
    }
  }

  /** `GET /api/setup` and `POST /api/setup`. */
  routes(): Hono<AppEnv> {
    const routes = new Hono<AppEnv>();
    routes.get("/", async (c) => c.json({ needed: await this.needed() }));
    routes.post("/", async (c) => {
      const parsed = z
        .object({
          code: z.string().min(10).max(100),
          email: z.email(),
          name: z.string().trim().min(1).max(120),
          // The setup page's OPAQUE registration (`OpaquePasswords`), never the password itself
          password: z.string().min(1).max(2048),
        })
        .safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success)
        throw HttpError.badRequest(
          "Enter the setup code, your name, email and a password.",
        );
      return c.json(await this.complete(parsed.data), 201);
    });
    return routes;
  }
}
