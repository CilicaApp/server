import { z } from "zod";
import { HttpError } from "../../http/errors.ts";
import { operation } from "../operation.ts";

/** Remote scheduled tasks (plan §12), by metadata only: the server can't read any task. */
export const taskOperations = [
  operation({
    id: "remoteTasks.overview",
    method: "GET",
    path: "/remote-tasks",
    summary:
      "Whether remote tasks are on and offered, how many tasks the server runs, runs in the last 24 hours by outcome, the runner's published key and each task-runner node's health.",
    scope: "jobs:read",
    handler: async ({ services }) => services.remoteTasks.overview(),
  }),

  operation({
    id: "remoteTasks.runs",
    method: "GET",
    path: "/remote-tasks/runs",
    summary:
      "Task runs, newest first: when each was due, started and finished, its outcome and error code. Filter by account or status; page with `before`.",
    scope: "jobs:read",
    query: z.object({
      accountId: z.string().max(100).optional(),
      status: z.enum(["queued", "running", "succeeded", "failed"]).optional(),
      before: z.uuid().optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    handler: async ({ services, input }) => ({
      runs: await services.remoteTasks.runs({
        userId: input.query.accountId,
        status: input.query.status,
        before: input.query.before,
        limit: input.query.limit,
      }),
    }),
  }),

  operation({
    id: "remoteTasks.forAccount",
    method: "GET",
    path: "/accounts/:id/remote-tasks",
    summary:
      "The tasks an account has the server run: whether each can run, when it runs next and how often. Never its name, prompt or scope.",
    scope: "accounts:read",
    params: z.object({ id: z.string().min(1).max(100) }),
    handler: async ({ services, input }) => ({
      tasks: await services.remoteTasks.forAccount(input.params.id),
    }),
  }),

  operation({
    id: "remoteTasks.delete",
    method: "DELETE",
    path: "/remote-tasks/:id",
    summary:
      "Stops the server running a task and destroys its key. Its owner sees that it needs turning on again.",
    scope: "jobs:write",
    destructive: true,
    params: z.object({ id: z.uuid() }),
    handler: async ({ services, input, actor }) => {
      await services.remoteTasks.adminRemove(input.params.id, actor);
    },
  }),

  operation({
    id: "remoteTasks.rotateRunnerKey",
    method: "POST",
    path: "/remote-tasks/runner-key/rotate",
    summary:
      "Gives the task runner a new key. Every task stops until its owner checks and allows the new key in the app.",
    scope: "jobs:write",
    destructive: true,
    handler: async ({ services, actor }) => {
      const health = await services.runnerBinary.health();
      if (!health.ok)
        throw new HttpError(
          503,
          "runner_unavailable",
          `The task runner isn't working, so it can't make a new key. ${health.problem}`,
        );
      const runner = await services.runnerKeys.rotate(
        services.runnerBinary,
        actor,
      );
      return { runner: { id: runner.id, keyId: runner.keyId } };
    },
  }),
];
