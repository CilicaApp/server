import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromBinary } from "@bufbuild/protobuf";
import { and, eq } from "drizzle-orm";
import { SYSTEM } from "../src/audit/audit-log.ts";
import {
  auditEvent,
  entitlement,
  job,
  plan,
  remoteTask,
  remoteTaskRun,
  space,
  usageEvent,
} from "../src/db/schema/index.ts";
import { Logger } from "../src/logger.ts";
import { ChangesSchema } from "../src/proto/cilica/sync/v1/sync_pb.ts";
import { JITTER_MS } from "../src/tasks/schedule.ts";
import {
  RUN_QUEUE,
  RUN_ATTEMPTS,
  TaskRunnerWorker,
} from "../src/tasks/task-runner-worker.ts";
import { body, createTestServer } from "./harness.ts";
import { type ReadyAccount, readyAccount } from "./support/accounts.ts";
import { b64, random } from "./support/client-keys.ts";
import { fakeAi } from "./support/upstreams.ts";

// ---------- A fake runner binary ---------- //

/** A stand-in for `cilica-task-runner`: answers as `mode.json` says, and keeps the last job. */
const dir = mkdtempSync(join(tmpdir(), "cilica-fake-runner-"));
writeFileSync(
  `${dir}/cilica-task-runner`,
  `#!${process.execPath}
const dir = import.meta.dir;
const b = (n) => Buffer.from(crypto.getRandomValues(new Uint8Array(n))).toString("base64url");
const command = process.argv[2];
if (command === "version") console.log(JSON.stringify({ version: "test", protocol: 1 }));
else if (command === "keygen") console.log(JSON.stringify({ id: crypto.randomUUID(), identity: b(64), encPk: b(32), signPk: b(32), keyId: Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString("hex") }));
else if (command === "run") {
  const job = await Bun.stdin.text();
  await Bun.write(dir + "/last-job.json", job);
  const mode = JSON.parse(await Bun.file(dir + "/mode.json").text());
  if (mode.sleepMs) await Bun.sleep(mode.sleepMs);
  console.log(JSON.stringify(mode.output));
}
`,
  { mode: 0o755 },
);

/** Makes the fake runner answer `output` to the next runs. */
function answer(output: Record<string, unknown>, sleepMs = 0) {
  writeFileSync(
    `${dir}/mode.json`,
    JSON.stringify({
      output: { code: null, envelope: null, epoch: null, ...output },
      sleepMs,
    }),
  );
}

// ---------- Set-up ---------- //

const server = await createTestServer({
  CILICA_TASK_RUNNER: `${dir}/cilica-task-runner`,
  CILICA_WEBHOOKS_ALLOW_PRIVATE: "true",
});
const { services, request } = server;
const db = services.db.primary;
const ai = fakeAi("anthropic");
const lines: string[] = [];
const worker = new TaskRunnerWorker({
  ...services,
  binary: services.runnerBinary,
  tokens: services.jobTokens,
  logger: new Logger({ level: "debug", sink: (line) => lines.push(line) }),
  apiUrl: "http://127.0.0.1:1",
});

afterAll(async () => {
  ai.stop();
  await worker.stop();
  for (const provider of (await services.aiProviders.list()).providers)
    await services.aiProviders.deleteProvider(provider.id, SYSTEM);
  await services.close();
});

beforeAll(async () => {
  // An AI model to run with, and a healthy runner
  const provider = await services.aiProviders.createProvider(
    {
      kind: "anthropic",
      name: "Anthropic",
      baseUrl: ai.url,
      apiKey: "sk-ant-runner-0001",
      enabled: true,
    },
    SYSTEM,
  );
  await services.aiProviders.createModel(
    {
      id: "rt-model",
      providerId: provider.id,
      upstreamModel: "claude-up",
      displayName: "Model",
      inputCreditsPerMTok: 1_000_000,
      outputCreditsPerMTok: 1_000_000,
      contextWindow: null,
      enabled: true,
      sortOrder: 0,
    },
    SYSTEM,
  );
  answer({ outcome: "succeeded" });
  await worker.heartbeat();
  await db
    .insert(plan)
    .values([
      {
        id: "rt-none",
        name: "No remote tasks",
        features: { ai: true, sync: true },
      },
      {
        id: "rt-one",
        name: "One remote task",
        features: { ai: true, remoteTasks: true },
        quotas: { remoteTasks: 1 },
      },
    ])
    .onConflictDoNothing();
});

beforeEach(() => {
  lines.length = 0;
  answer({ outcome: "succeeded" });
});

/** The runner as clients see it. */
async function runner(account: ReadyAccount) {
  return (await body(await account.api("/tasks/runner"))).runner;
}

/** A registration body for `account`'s current key epoch. */
async function registration(
  account: ReadyAccount,
  extra: Record<string, unknown> = {},
) {
  const published = await runner(account);
  return {
    runnerId: published.id,
    runnerKeyId: published.keyId,
    sealedKey: b64(random(180)),
    keyEpoch: 0,
    scopeTag: b64(random(32)),
    schedule: { type: "daily", hour: 9, minute: 0 },
    timeZone: "Europe/Ljubljana",
    model: "rt-model",
    ...extra,
  };
}

/** Hands a task to the server for `account`. Returns the task id and what was sent. */
async function handOver(
  account: ReadyAccount,
  extra: Record<string, unknown> = {},
) {
  const taskId = Bun.randomUUIDv7();
  const sent = await registration(account, extra);
  const response = await account.api(`/tasks/remote/${taskId}`, {
    method: "PUT",
    json: sent,
  });
  expect(response.status).toBe(200);
  return { taskId, sent };
}

/** Makes a task due now. */
async function due(taskId: string) {
  await db
    .update(remoteTask)
    .set({ nextRunAt: new Date(Date.now() - 1000) })
    .where(eq(remoteTask.id, taskId));
}

/** The run started for a task. */
async function runOf(taskId: string) {
  const [run] = await db
    .select()
    .from(remoteTaskRun)
    .where(eq(remoteTaskRun.taskId, taskId));
  return run!;
}

/** Runs a run's job as the queue would. */
function work(runId: string, attempt = 1) {
  return worker.run(
    { id: Bun.randomUUIDv7(), queue: RUN_QUEUE, payload: { runId }, attempt },
    new AbortController().signal,
  );
}

/** A running run for `account`, with a job token for it. */
async function runningRun(account: ReadyAccount) {
  const { taskId } = await handOver(account);
  const runId = Bun.randomUUIDv7();
  await db.insert(remoteTaskRun).values({
    id: runId,
    taskId,
    userId: account.userId,
    status: "running",
    scheduledFor: new Date(),
  });
  const published = await runner(account);
  const token = services.jobTokens.issue({
    userId: account.userId,
    runId,
    taskId,
    runnerId: published.id,
    expiresAt: Date.now() + 60_000,
  });
  return { taskId, runId, token, runnerId: published.id as string };
}

// ---------- Tests ---------- //

describe("offering remote tasks", () => {
  test("the server offers them once the runner is healthy and there's a model", async () => {
    const capabilities = await body(await request("/.well-known/cilica"));
    expect(capabilities.features.remoteTasks).toBeDefined();
    const me = await readyAccount(server);
    const published = await runner(me);
    expect(published.keyId).toMatch(/^[0-9a-f]{16}$/);
    expect(Buffer.from(published.encPk, "base64url").byteLength).toBe(32);
    expect(Buffer.from(published.signPk, "base64url").byteLength).toBe(32);
  });

  test("an account whose plan doesn't include them gets no runner and can't hand over", async () => {
    const me = await readyAccount(server);
    const body_ = await registration(me);
    await db.insert(entitlement).values({
      subjectType: "user",
      subjectId: me.userId,
      planId: "rt-none",
      source: "test",
    });
    expect(await runner(me)).toBeNull();
    const refused = await me.api(`/tasks/remote/${Bun.randomUUIDv7()}`, {
      method: "PUT",
      json: body_,
    });
    expect(refused.status).toBe(402);
    expect((await body(refused)).error.code).toBe("not_included");
  });
});

describe("task keys", () => {
  test("are stored sealed under the master key, and destroyed on request", async () => {
    const me = await readyAccount(server);
    const { taskId, sent } = await handOver(me);

    // Sealed again at rest; only the server can open the seal (the key inside stays sealed to the runner)
    const [row] = await db
      .select()
      .from(remoteTask)
      .where(eq(remoteTask.id, taskId));
    expect(row!.sealedKey.startsWith("cs1.")).toBe(true);
    expect(row!.sealedKey).not.toContain(sent.sealedKey);
    expect(await services.remoteTasks.sealedKey(taskId, row!.sealedKey)).toBe(
      sent.sealedKey,
    );
    await expect(
      services.remoteTasks.sealedKey(Bun.randomUUIDv7(), row!.sealedKey),
    ).rejects.toThrow();

    // The owner's devices see it scheduled at 9:00 in its time zone, within the jitter window
    const listed = await body(await me.api("/tasks/remote"));
    expect(listed.tasks).toHaveLength(1);
    expect(listed.tasks[0]).toMatchObject({
      taskId,
      status: "active",
      reason: null,
    });
    const next = new Date(listed.tasks[0].nextRunAt);
    const nine = services.remoteTasks.scheduler.next(
      sent.schedule as never,
      "Europe/Ljubljana",
      new Date(),
    );
    expect(next.getTime() - nine.getTime()).toBeGreaterThanOrEqual(0);
    expect(next.getTime() - nine.getTime()).toBeLessThan(JITTER_MS);
    expect(JSON.stringify(listed)).not.toContain(sent.sealedKey);

    // Turning it off destroys the key
    expect(
      (await me.api(`/tasks/remote/${taskId}`, { method: "DELETE" })).status,
    ).toBe(200);
    expect(
      await db.select().from(remoteTask).where(eq(remoteTask.id, taskId)),
    ).toHaveLength(0);
    expect(
      (await me.api(`/tasks/remote/${taskId}`, { method: "DELETE" })).status,
    ).toBe(404);
  });

  test("a key for another runner key, an older space key or someone else's task is refused", async () => {
    const me = await readyAccount(server);
    const other = await readyAccount(server);
    const put = (account: ReadyAccount, taskId: string, json: unknown) =>
      account.api(`/tasks/remote/${taskId}`, { method: "PUT", json });

    const wrongRunner = await put(
      me,
      Bun.randomUUIDv7(),
      await registration(me, { runnerKeyId: "0000000000000000" }),
    );
    expect((await body(wrongRunner)).error.code).toBe("runner_key_changed");
    const oldEpoch = await put(
      me,
      Bun.randomUUIDv7(),
      await registration(me, { keyEpoch: 3 }),
    );
    expect((await body(oldEpoch)).error.code).toBe("key_outdated");
    const badZone = await put(
      me,
      Bun.randomUUIDv7(),
      await registration(me, { timeZone: "Mars/Olympus" }),
    );
    expect(badZone.status).toBe(400);

    // Someone else's task id looks like nothing at all
    const { taskId } = await handOver(other);
    expect((await put(me, taskId, await registration(me))).status).toBe(404);
    expect(
      (await me.api(`/tasks/remote/${taskId}`, { method: "DELETE" })).status,
    ).toBe(404);
  });

  test("the plan's number of remote tasks is kept", async () => {
    const me = await readyAccount(server);
    await db.insert(entitlement).values({
      subjectType: "user",
      subjectId: me.userId,
      planId: "rt-one",
      source: "test",
    });
    const { taskId, sent } = await handOver(me);
    const second = await me.api(`/tasks/remote/${Bun.randomUUIDv7()}`, {
      method: "PUT",
      json: await registration(me),
    });
    expect(second.status).toBe(402);
    expect((await body(second)).error.code).toBe("quota_exceeded");
    // Handing the same task over again is fine
    expect(
      (await me.api(`/tasks/remote/${taskId}`, { method: "PUT", json: sent }))
        .status,
    ).toBe(200);
  });
});

describe("scheduling", () => {
  test("each due task starts once, however many dispatchers run", async () => {
    const me = await readyAccount(server);
    const tasks = [await handOver(me), await handOver(me), await handOver(me)];
    for (const { taskId } of tasks) await due(taskId);

    const [a, b] = await Promise.all([worker.dispatch(), worker.dispatch()]);
    expect(a + b).toBeGreaterThanOrEqual(3);
    for (const { taskId } of tasks) {
      const runs = await db
        .select()
        .from(remoteTaskRun)
        .where(eq(remoteTaskRun.taskId, taskId));
      expect(runs).toHaveLength(1);
      expect(runs[0]!.status).toBe("queued");
      const [row] = await db
        .select()
        .from(remoteTask)
        .where(eq(remoteTask.id, taskId));
      expect(row!.nextRunAt.getTime()).toBeGreaterThan(Date.now());
      expect(row!.lastScheduledAt).not.toBeNull();
    }
    const jobs = await db.select().from(job).where(eq(job.queue, RUN_QUEUE));
    for (const { taskId } of tasks)
      expect(
        jobs.filter((row) => row.dedupeKey?.startsWith(taskId)),
      ).toHaveLength(1);
    expect(await worker.dispatch()).toBe(0);
  });

  test("a task whose space key changed waits for one of its owner's computers", async () => {
    const me = await readyAccount(server);
    const { taskId } = await handOver(me);
    await db.update(space).set({ epoch: 1 }).where(eq(space.id, me.spaceId));
    await due(taskId);
    await worker.dispatch();
    expect(
      await db
        .select()
        .from(remoteTaskRun)
        .where(eq(remoteTaskRun.taskId, taskId)),
    ).toHaveLength(0);
    const listed = await body(await me.api("/tasks/remote"));
    expect(listed.tasks[0]).toMatchObject({
      status: "needs_key",
      reason: "space_key_rotated",
      nextRunAt: null,
    });

    // A fresh key for the new epoch makes it run again
    expect(
      (
        await me.api(`/tasks/remote/${taskId}`, {
          method: "PUT",
          json: await registration(me, { keyEpoch: 1 }),
        })
      ).status,
    ).toBe(200);
    expect((await body(await me.api("/tasks/remote"))).tasks[0].status).toBe(
      "active",
    );
  });
});

describe("runs", () => {
  test("a run happens in a runner process, and its result waits until a device collects it", async () => {
    const me = await readyAccount(server);
    const { taskId, sent } = await handOver(me);
    await due(taskId);
    await worker.dispatch();
    const run = await runOf(taskId);
    answer({ outcome: "succeeded", envelope: "c2VhbGVkLXJlc3VsdA", epoch: 0 });
    await work(run.id);

    // The runner got the job on standard input, with what it needs to open the task key
    const handed = JSON.parse(await Bun.file(`${dir}/last-job.json`).text());
    expect(handed).toMatchObject({
      v: 1,
      runId: run.id,
      taskId,
      accountId: me.userId,
      spaceId: me.spaceId,
      sealedKey: sent.sealedKey,
      model: "rt-model",
    });
    expect(handed.runner.identity).toBeString();
    expect(handed.directory.devices[0].id).toBe(me.deviceId);

    // Nothing secret reached the logs
    const logged = lines.join("\n");
    for (const secret of [
      handed.token,
      handed.runner.identity,
      sent.sealedKey,
      handed.scopeTag,
    ])
      expect(logged).not.toContain(secret);

    // The owner collects the result, and the server lets it go
    const done = await runOf(taskId);
    expect(done).toMatchObject({ status: "succeeded", errorCode: null });
    expect(done.startedAt!.getTime()).toBeLessThanOrEqual(
      done.finishedAt!.getTime(),
    );
    const listed = await body(await me.api("/tasks/remote"));
    expect(listed.runs).toEqual([
      expect.objectContaining({
        runId: run.id,
        taskId,
        status: "succeeded",
        envelope: "c2VhbGVkLXJlc3VsdA",
      }),
    ]);
    expect(
      (
        await me.api(`/tasks/remote/runs/${run.id}/ack`, {
          method: "POST",
          json: {},
        })
      ).status,
    ).toBe(200);
    expect((await body(await me.api("/tasks/remote"))).runs).toHaveLength(0);
    expect((await runOf(taskId)).envelope).toBeNull();
  });

  test("a run the runner refuses because the task changed destroys its key", async () => {
    const me = await readyAccount(server);
    const { taskId } = await handOver(me);
    await due(taskId);
    await worker.dispatch();
    answer({ outcome: "refused", code: "task_off" });
    await work((await runOf(taskId)).id);
    expect(
      await db.select().from(remoteTask).where(eq(remoteTask.id, taskId)),
    ).toHaveLength(0);
    expect(await runOf(taskId)).toMatchObject({
      status: "failed",
      errorCode: "task_off",
    });
    const listed = await body(await me.api("/tasks/remote"));
    expect(listed.runs[0]).toMatchObject({
      status: "failed",
      errorCode: "task_off",
      envelope: null,
    });
  });

  test("a runner that can't reach the server is retried, then reported", async () => {
    const me = await readyAccount(server);
    const { taskId } = await handOver(me);
    await due(taskId);
    await worker.dispatch();
    const run = await runOf(taskId);
    answer({ outcome: "retry", code: "server_unreachable" });
    await expect(work(run.id, 1)).rejects.toThrow();
    expect((await runOf(taskId)).status).toBe("queued");
    await work(run.id, RUN_ATTEMPTS);
    expect(await runOf(taskId)).toMatchObject({
      status: "failed",
      errorCode: "server_unreachable",
    });
  });

  test("a failed run keeps the runner's error code", async () => {
    const me = await readyAccount(server);
    const { taskId } = await handOver(me);
    await due(taskId);
    await worker.dispatch();
    answer({ outcome: "failed", code: "model_refused" });
    await work((await runOf(taskId)).id);
    expect(await runOf(taskId)).toMatchObject({
      status: "failed",
      errorCode: "model_refused",
    });
  });

  test("an unexpected server error on the last try fails the run instead of leaving it queued", async () => {
    const me = await readyAccount(server);
    const { taskId } = await handOver(me);
    await due(taskId);
    await worker.dispatch();
    const run = await runOf(taskId);

    // Plan lookups break for a moment
    const forUser = services.entitlements.forUser;
    services.entitlements.forUser = () => Promise.reject(new Error("boom"));
    try {
      const job = (attempt: number) => ({
        id: Bun.randomUUIDv7(),
        queue: RUN_QUEUE,
        payload: { runId: run.id },
        attempt,
      });
      const signal = new AbortController().signal;
      await expect(worker.attempt(job(1), signal)).rejects.toThrow("boom");
      expect((await runOf(taskId)).status).toBe("queued");
      await worker.attempt(job(RUN_ATTEMPTS), signal);
    } finally {
      services.entitlements.forUser = forUser;
    }
    expect(await runOf(taskId)).toMatchObject({
      status: "failed",
      errorCode: "server_error",
    });
  });

  test("a run stopped part-way (the server shutting down) is tried again", async () => {
    const me = await readyAccount(server);
    const { taskId } = await handOver(me);
    await due(taskId);
    await worker.dispatch();
    answer({ outcome: "succeeded" }, 5_000);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const run = await runOf(taskId);
    await expect(
      worker.run(
        {
          id: Bun.randomUUIDv7(),
          queue: RUN_QUEUE,
          payload: { runId: run.id },
          attempt: 1,
        },
        controller.signal,
      ),
    ).rejects.toThrow();
    expect((await runOf(taskId)).status).toBe("queued");
  });
});

describe("job tokens", () => {
  test("read only the owner's personal space, and only while the run runs", async () => {
    const me = await readyAccount(server);
    const { runId, token, runnerId } = await runningRun(me);
    const as = (
      headers: Record<string, string>,
      path = "/api/v1/runner/changes",
    ) => request(path, { headers });

    const changes = await as({
      authorization: `Bearer ${token}`,
      "x-cilica-device": runnerId,
    });
    expect(changes.status).toBe(200);
    expect(
      fromBinary(ChangesSchema, new Uint8Array(await changes.arrayBuffer()))
        .spaceId,
    ).toBe(me.spaceId);

    // Another device id, a forged token, a missing note
    expect(
      (
        await as({
          authorization: `Bearer ${token}`,
          "x-cilica-device": me.deviceId,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await as({
          authorization: `Bearer ${token.slice(0, -2)}xx`,
          "x-cilica-device": runnerId,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await as(
          { authorization: `Bearer ${token}`, "x-cilica-device": runnerId },
          `/api/v1/runner/docs/${Bun.randomUUIDv7()}`,
        )
      ).status,
    ).toBe(404);
    // A job token is no session for the rest of the API
    expect(
      (
        await as(
          { authorization: `Bearer ${token}`, "x-cilica-device": runnerId },
          "/api/v1/keys",
        )
      ).status,
    ).toBe(401);

    // Once the run ends, the token is worthless
    await db
      .update(remoteTaskRun)
      .set({ status: "succeeded" })
      .where(eq(remoteTaskRun.id, runId));
    expect(
      (
        await as({
          authorization: `Bearer ${token}`,
          "x-cilica-device": runnerId,
        })
      ).status,
    ).toBe(401);
  });

  test("AI use from a run goes through the gateway and is metered to the owner", async () => {
    const me = await readyAccount(server);
    const { runId, token, runnerId } = await runningRun(me);
    const ask = () =>
      request("/api/v1/ai/anthropic/v1/messages", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "x-cilica-device": runnerId,
          "anthropic-version": "2026-10-21",
        },
        json: {
          model: "rt-model",
          max_tokens: 50,
          stream: true,
          messages: [{ role: "user", content: "Tidy my notes" }],
        },
      });
    const reply = await ask();
    expect(reply.status).toBe(200);
    await reply.text();
    // Metering is written as the stream ends
    for (let i = 0; i < 50; i++) {
      if (
        (
          await db
            .select()
            .from(usageEvent)
            .where(eq(usageEvent.userId, me.userId))
        ).length > 0
      )
        break;
      await Bun.sleep(20);
    }
    const usage = await db
      .select()
      .from(usageEvent)
      .where(
        and(eq(usageEvent.userId, me.userId), eq(usageEvent.feature, "ai")),
      );
    expect(usage).toHaveLength(1);
    expect(usage[0]!.resource).toBe("rt-model");

    await db
      .update(remoteTaskRun)
      .set({ status: "failed" })
      .where(eq(remoteTaskRun.id, runId));
    expect((await ask()).status).toBe(401);
  });
});

describe("administration", () => {
  test("the management API reports tasks and runs, stops a task and rotates the runner key, audited", async () => {
    const me = await readyAccount(server);
    const { taskId } = await handOver(me);
    const serviceAccount = await services.apiKeys.createServiceAccount(
      { name: "Ops" },
      SYSTEM,
    );
    const { key } = await services.apiKeys.createKey(
      serviceAccount.id,
      { scopes: ["jobs:read", "jobs:write", "accounts:read"] },
      SYSTEM,
    );
    const manage = (
      path: string,
      init: RequestInit & { json?: unknown } = {},
    ) => {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${key}`);
      if (init.method && init.method !== "GET")
        headers.set("idempotency-key", Bun.randomUUIDv7());
      return request(`/api/manage/v1${path}`, { ...init, headers });
    };

    // Metadata only
    const overview = await body(await manage("/remote-tasks"));
    expect(overview).toMatchObject({ enabled: true, offered: true });
    expect(overview.tasks.total).toBeGreaterThan(0);
    expect(overview.nodes[0]).toMatchObject({ version: "test", healthy: true });
    const runs = await body(await manage("/remote-tasks/runs?limit=5"));
    expect(Array.isArray(runs.runs)).toBe(true);
    const tasks = await body(
      await manage(`/accounts/${me.userId}/remote-tasks`),
    );
    expect(tasks.tasks).toEqual([
      expect.objectContaining({
        taskId,
        status: "active",
        scheduleType: "daily",
      }),
    ]);
    expect(JSON.stringify(tasks)).not.toContain("sealed");

    // Stopping one task destroys its key
    expect(
      (await manage(`/remote-tasks/${taskId}`, { method: "DELETE" })).status,
    ).toBe(204);
    expect(
      await db.select().from(remoteTask).where(eq(remoteTask.id, taskId)),
    ).toHaveLength(0);
    const stopped = await db
      .select()
      .from(auditEvent)
      .where(
        and(
          eq(auditEvent.action, "remote_tasks.task.delete"),
          eq(auditEvent.targetId, taskId),
        ),
      );
    expect(stopped).toHaveLength(1);

    // A new runner key stops every task until its owner allows it
    const { taskId: other } = await handOver(me);
    const before = await runner(me);
    const rotated = await body(
      await manage("/remote-tasks/runner-key/rotate", { method: "POST" }),
    );
    expect(rotated.runner.keyId).not.toBe(before.keyId);
    expect((await runner(me)).keyId).toBe(rotated.runner.keyId);
    const listed = await body(await me.api("/tasks/remote"));
    expect(listed.tasks.find((t: any) => t.taskId === other)).toMatchObject({
      status: "needs_key",
      reason: "runner_key_changed",
    });
    expect(
      await db
        .select()
        .from(auditEvent)
        .where(eq(auditEvent.action, "remote_tasks.runner_key.rotate")),
    ).toHaveLength(1);

    // Read-only keys can't change anything
    const { key: readOnly } = await services.apiKeys.createKey(
      serviceAccount.id,
      { scopes: ["jobs:read"] },
      SYSTEM,
    );
    const denied = await request(
      "/api/manage/v1/remote-tasks/runner-key/rotate",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${readOnly}`,
          "idempotency-key": Bun.randomUUIDv7(),
        },
      },
    );
    expect(denied.status).toBe(403);
  });

  test("turning remote tasks off stops offering them", async () => {
    await services.settings.set("remoteTasks.enabled", false, SYSTEM);
    try {
      const capabilities = await body(await request("/.well-known/cilica"));
      expect(capabilities.features.remoteTasks).toBeUndefined();
      const me = await readyAccount(server);
      expect(await runner(me)).toBeNull();
    } finally {
      await services.settings.set("remoteTasks.enabled", true, SYSTEM);
    }
  });
});

describe("a plan without server runs", () => {
  test("pauses the task without failing runs, keeps its key, and resumes on its own", async () => {
    const me = await readyAccount(server);
    const { taskId } = await handOver(me);
    const [before] = await db
      .select()
      .from(remoteTask)
      .where(eq(remoteTask.id, taskId));

    // The plan lapses: dispatch after dispatch, no run and no failure, just paused
    const [lapse] = await db
      .insert(entitlement)
      .values({
        subjectType: "user",
        subjectId: me.userId,
        planId: "rt-none",
        source: "test",
      })
      .returning();
    for (let i = 0; i < 3; i++) {
      await due(taskId);
      await worker.dispatch();
    }
    expect(
      await db
        .select()
        .from(remoteTaskRun)
        .where(eq(remoteTaskRun.taskId, taskId)),
    ).toHaveLength(0);
    const paused = await body(await me.api("/tasks/remote"));
    expect(paused.tasks[0]).toMatchObject({
      taskId,
      status: "paused",
      reason: "plan_lapsed",
      nextRunAt: null,
    });
    expect(paused.runs).toHaveLength(0);
    const [kept] = await db
      .select()
      .from(remoteTask)
      .where(eq(remoteTask.id, taskId));
    expect(kept!.sealedKey).toBe(before!.sealedKey);
    const overview = await services.remoteTasks.overview();
    expect(overview.tasks.pausedByPlan).toBeGreaterThan(0);
    const run = await me.api(`/tasks/remote/${taskId}/run`, {
      method: "POST",
      json: {},
    });
    expect((await body(run)).error.code).toBe("plan_paused");

    // The plan comes back: the next due time runs with the same key
    await db.delete(entitlement).where(eq(entitlement.id, lapse!.id));
    await due(taskId);
    expect(await worker.dispatch()).toBe(1);
    expect((await body(await me.api("/tasks/remote"))).tasks[0]).toMatchObject({
      status: "active",
      reason: null,
    });
    expect(await runOf(taskId)).toMatchObject({ status: "queued" });
  });

  test("a run queued just before the plan lapsed is dropped quietly", async () => {
    const me = await readyAccount(server);
    const { taskId } = await handOver(me);
    await due(taskId);
    await worker.dispatch();
    const run = await runOf(taskId);
    await db.insert(entitlement).values({
      subjectType: "user",
      subjectId: me.userId,
      planId: "rt-none",
      source: "test",
    });
    await work(run.id);
    expect(
      await db
        .select()
        .from(remoteTaskRun)
        .where(eq(remoteTaskRun.taskId, taskId)),
    ).toHaveLength(0);
    expect((await body(await me.api("/tasks/remote"))).tasks[0].status).toBe(
      "paused",
    );
  });
});

describe("run now", () => {
  test("queues a run straight away, once at a time, collected like a scheduled one", async () => {
    const me = await readyAccount(server);
    const { taskId } = await handOver(me);
    const started = await me.api(`/tasks/remote/${taskId}/run`, {
      method: "POST",
      json: {},
    });
    expect(started.status).toBe(202);
    const { runId, status } = await body(started);
    expect(status).toBe("queued");
    const jobs = await db.select().from(job).where(eq(job.queue, RUN_QUEUE));
    expect(
      jobs.filter((row) => row.dedupeKey === `${taskId}:now:${runId}`),
    ).toHaveLength(1);

    // The owner's devices see it in progress; a second Run now, or the schedule, doesn't add one
    expect(
      (await body(await me.api("/tasks/remote"))).tasks[0].activeRun,
    ).toEqual({ runId, status: "queued" });
    const again = await me.api(`/tasks/remote/${taskId}/run`, {
      method: "POST",
      json: {},
    });
    expect(again.status).toBe(409);
    expect((await body(again)).error.code).toBe("run_in_progress");
    await due(taskId);
    await worker.dispatch();
    expect(
      await db
        .select()
        .from(remoteTaskRun)
        .where(eq(remoteTaskRun.taskId, taskId)),
    ).toHaveLength(1);

    // It runs and its result waits like any run
    answer({ outcome: "succeeded", envelope: "bm93", epoch: 0 });
    await work(runId);
    const listed = await body(await me.api("/tasks/remote"));
    expect(listed.tasks[0].activeRun).toBeNull();
    expect(listed.runs).toEqual([
      expect.objectContaining({ runId, status: "succeeded", envelope: "bm93" }),
    ]);
    expect(
      (
        await me.api(`/tasks/remote/${taskId}/run`, {
          method: "POST",
          json: {},
        })
      ).status,
    ).toBe(202);
  });

  test("is refused for someone else's task or one whose key can't be used", async () => {
    const me = await readyAccount(server);
    const other = await readyAccount(server);
    const { taskId } = await handOver(other);
    expect(
      (
        await me.api(`/tasks/remote/${taskId}/run`, {
          method: "POST",
          json: {},
        })
      ).status,
    ).toBe(404);
    const mine = await handOver(me);
    await db.update(space).set({ epoch: 1 }).where(eq(space.id, me.spaceId));
    const refused = await me.api(`/tasks/remote/${mine.taskId}/run`, {
      method: "POST",
      json: {},
    });
    expect((await body(refused)).error.code).toBe("needs_key");
  });
});
