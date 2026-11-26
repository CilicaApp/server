import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { z } from "zod";
import type { AppEnv } from "../http/app.ts";
import { HttpError } from "../http/errors.ts";
import { requireSession } from "../http/session.ts";
import { type DeviceEnv, requireDevice } from "../keys/routes.ts";
import type { Services } from "../services.ts";
import {
  ChangesSchema,
  DocLogSchema,
} from "../proto/cilica/sync/v1/sync_pb.ts";
import {
  changesMessage,
  count,
  docLogMessage,
  id,
  respond,
} from "../sync/routes.ts";
import { type JobClaims, JobTokens } from "./job-tokens.ts";
import { registerSchema, rescheduleSchema } from "./remote-tasks.ts";
import { RUN_ATTEMPTS, RUN_QUEUE } from "./task-runner-worker.ts";

/** Parses a JSON body or throws a 400 that says which field is wrong. */
async function parse<T extends z.ZodType>(
  schema: T,
  request: Request,
): Promise<z.output<T>> {
  const result = schema.safeParse(await request.json().catch(() => undefined));
  if (!result.success) {
    const issue = result.error.issues[0];
    throw HttpError.badRequest(
      `${issue?.path.join(".") || "The request"}: ${issue?.message ?? "isn't valid"}.`,
    );
  }
  return result.data;
}

/** The bearer token on a request, if any. */
function bearer(request: Request): string | undefined {
  const header = request.headers.get("authorization") ?? "";
  return header.toLowerCase().startsWith("bearer ")
    ? header.slice(7).trim()
    : undefined;
}

// ---------- Job tokens ---------- //

/** Request variables for the runner's routes. */
export interface RunnerEnv extends AppEnv {
  Variables: AppEnv["Variables"] & { job: JobClaims; spaceId: string };
}

/**
 * Requires a task run's job token (`Authorization: Bearer cilica-run.…` with the runner's id in
 * `X-Cilica-Device`) for a run that is still running. Sets the run's claims and the owner's
 * personal space.
 */
export function requireJobToken(services: Services) {
  return createMiddleware<RunnerEnv>(async (c, next) => {
    const claims = services.jobTokens.read(bearer(c.req.raw) ?? "");
    if (!claims || c.req.header("x-cilica-device") !== claims.runnerId)
      throw HttpError.unauthorized("This task run has ended.");
    const scope = await services.remoteTasks.jobScope(claims);
    if (!scope) throw HttpError.unauthorized("This task run has ended.");
    c.set("job", claims);
    c.set("spaceId", scope.spaceId);
    await next();
  });
}

/**
 * For the AI gateway: a signed-in registered device, or a running task's job token, which acts
 * as the task's owner so the run's AI use is metered to them like any other.
 */
export function requireDeviceOrJob(services: Services) {
  const session = requireSession(services.auth);
  const device = requireDevice(services);
  const job = requireJobToken(services);
  return createMiddleware<DeviceEnv>(async (c, next) => {
    if (!JobTokens.isJobToken(bearer(c.req.raw) ?? "")) {
      await session(c as never, async () => {
        await device(c, next);
      });
      return;
    }
    await job(c as never, async () => {
      const claims = (c as unknown as { get(key: "job"): JobClaims }).get(
        "job",
      );
      c.set("user", { id: claims.userId } as never);
      c.set("deviceId", claims.runnerId);
      await next();
    });
  });
}

// ---------- The runner's reads ---------- //

/**
 * What a task runner process reads, as the run's owner and only their personal space (plan §12):
 * `GET /api/v1/runner/changes` and `GET /api/v1/runner/docs/:doc`, protobuf like the sync API.
 * Mounted before the other `/api/v1` routes, since it signs in with a job token.
 */
export function runnerRoutes(services: Services): Hono<AppEnv> {
  const routes = new Hono<RunnerEnv>();
  routes.use("*", requireJobToken(services));
  const actor = (job: JobClaims) => ({
    userId: job.userId,
    deviceId: job.runnerId,
  });

  // What changed in the personal space
  routes.get("/changes", async (c) => {
    const spaceId = c.get("spaceId");
    const result = await services.sync.changes(
      actor(c.get("job")),
      spaceId,
      count(c.req.query("since"), 0),
      count(c.req.query("limit"), 500),
    );
    return respond(c, ChangesSchema, changesMessage(spaceId, result));
  });

  // A note body in the personal space, and nowhere else
  routes.get("/docs/:doc", async (c) => {
    const docId = id(c.req.param("doc"), "note");
    const job = c.get("job");
    if (
      (await services.sync.readableDocSpace(actor(job), docId)).spaceId !==
      c.get("spaceId")
    )
      throw HttpError.notFound();
    return respond(
      c,
      DocLogSchema,
      docLogMessage(
        await services.sync.docLog(
          actor(job),
          docId,
          count(c.req.query("after"), 0),
        ),
      ),
    );
  });

  return routes as unknown as Hono<AppEnv>;
}

// ---------- The owner's devices ---------- //

/** The JSON for a runner, as clients pin it. */
function runnerJson(
  runner: Awaited<ReturnType<Services["remoteTasks"]["runnerFor"]>>,
) {
  return runner
    ? {
        id: runner.id,
        keyId: runner.keyId,
        encPk: Buffer.from(runner.encPk).toString("base64url"),
        signPk: Buffer.from(runner.signPk).toString("base64url"),
      }
    : null;
}

/**
 * Remote tasks for a signed-in registered device (plan §12, docs/sync/server-api.md):
 *
 * - `GET /tasks/runner`: the runner to seal task keys to, or `null` when this account can't run
 *   tasks here.
 * - `GET /tasks/remote`: the account's server-run tasks and run outcomes not collected yet.
 * - `PUT /tasks/remote/:id`: hands over a task key with its schedule.
 * - `PATCH /tasks/remote/:id`: a new schedule.
 * - `DELETE /tasks/remote/:id`: destroys the task key.
 * - `POST /tasks/remote/:id/run`: Run now, on the server, like a scheduled run.
 * - `POST /tasks/remote/runs/:id/ack`: an outcome was collected.
 */
export function taskRoutes(services: Services): Hono<AppEnv> {
  const routes = new Hono<DeviceEnv>();
  const remote = services.remoteTasks;
  routes.use("/tasks/*", requireSession(services.auth));
  routes.use("/tasks/*", requireDevice(services));
  const taskId = (value: string | undefined) => id(value, "task");

  routes.get("/tasks/runner", async (c) =>
    c.json({ runner: runnerJson(await remote.runnerFor(c.get("user").id)) }),
  );
  routes.get("/tasks/remote", async (c) => {
    c.header("cache-control", "no-store");
    return c.json(await remote.forOwner(c.get("user").id));
  });
  routes.put("/tasks/remote/:id", async (c) =>
    c.json(
      await remote.register(
        c.get("user").id,
        taskId(c.req.param("id")),
        await parse(registerSchema, c.req.raw),
      ),
    ),
  );
  routes.patch("/tasks/remote/:id", async (c) =>
    c.json(
      await remote.reschedule(
        c.get("user").id,
        taskId(c.req.param("id")),
        await parse(rescheduleSchema, c.req.raw),
      ),
    ),
  );
  routes.delete("/tasks/remote/:id", async (c) => {
    await remote.remove(c.get("user").id, taskId(c.req.param("id")));
    return c.json({ ok: true });
  });
  routes.post("/tasks/remote/:id/run", async (c) =>
    c.json(
      await remote.runNow(
        c.get("user").id,
        taskId(c.req.param("id")),
        RUN_QUEUE,
        RUN_ATTEMPTS,
      ),
      202,
    ),
  );
  routes.post("/tasks/remote/runs/:id/ack", async (c) => {
    await remote.acknowledge(c.get("user").id, id(c.req.param("id"), "run"));
    return c.json({ ok: true });
  });

  return routes as unknown as Hono<AppEnv>;
}
