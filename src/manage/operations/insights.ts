import { z } from "zod";
import { periodOf } from "../../usage/metering.ts";
import { ServerInsights } from "../insights.ts";
import { operation } from "../operation.ts";

/** The server as a whole: health and counts, the node, usage by month and the job queues (plan §13). */
export const insightOperations = [
  operation({
    id: "overview.get",
    method: "GET",
    path: "/overview",
    summary:
      "Health of each service, counts of accounts, organisations and devices, storage used, sign-ups by week, the job queue and what's still to set up.",
    scope: "accounts:read",
    handler: ({ services }) => new ServerInsights(services).overview(),
  }),

  operation({
    id: "system.get",
    method: "GET",
    path: "/system",
    summary:
      "Server and protocol versions, migrations, this node's roles, where the dashboard is served and how many people use the server.",
    scope: "settings:read",
    handler: ({ services }) => new ServerInsights(services).system(),
  }),

  operation({
    id: "usage.summary",
    method: "GET",
    path: "/usage",
    summary:
      "AI credits and transcription seconds across the server in a calendar month (UTC), this one by default: by day, and the 50 accounts that used most.",
    scope: "usage:read",
    query: z.object({
      period: z
        .string()
        .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "use YYYY-MM")
        .optional(),
    }),
    handler: ({ services, input }) =>
      new ServerInsights(services).usage(periodOf(input.query.period)),
  }),

  operation({
    id: "jobs.queues",
    method: "GET",
    path: "/jobs/queues",
    summary:
      "Each background queue's due, scheduled, running and failed jobs, and the recurring schedules.",
    scope: "jobs:read",
    handler: ({ services }) => new ServerInsights(services).queues(),
  }),
];
