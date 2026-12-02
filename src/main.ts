/**
 * The `cilica-server` command.
 *
 *   cilica-server serve     Run the roles in CILICA_ROLES (default: all of them: api, realtime, worker, tasks)
 *   cilica-server migrate   Apply database migrations and exit
 *   cilica-server keygen    Print a new random master key
 *   cilica-server healthcheck  Exit 0 if the local server answers (for container health checks)
 *   cilica-server setup-code  Print a new first-run setup code (only while the server has no owner)
 */
import { Setup } from "./account/setup.ts";
import { Config, ConfigError } from "./config.ts";
import { HttpApp } from "./http/app.ts";
import { type SocketData, SocketRouter } from "./http/sockets.ts";
import { Housekeeping } from "./jobs/housekeeping.ts";
import { Services } from "./services.ts";
import { TaskRunnerWorker } from "./tasks/task-runner-worker.ts";

// ---------- Commands ---------- //

/** Runs the configured roles until the process is told to stop. */
async function serve(config: Config): Promise<void> {
  const services = await Services.create(config);
  const { logger } = services;
  logger.info("starting cilica server", config.describe());
  logger.info("web editor build", services.webEditor.files.describe());

  // Self-hosted servers migrate on start; Cilica Cloud runs `migrate` as its own deploy step
  if (config.env.CILICA_MIGRATE_ON_START) await services.db.migrate(logger);

  // API and realtime roles share one listener: HTTP for the API, WebSocket upgrades for realtime
  // and transcription streams
  const stoppers: Array<() => Promise<void>> = [];
  if (config.has("api") || config.has("realtime")) {
    const app = config.has("api") ? new HttpApp(services) : undefined;
    const sockets = new SocketRouter(services.realtime, services.transcription);
    const server = Bun.serve<SocketData>({
      hostname: config.env.CILICA_HOST,
      port: config.env.CILICA_PORT,
      maxRequestBodySize: 512 * 1024 * 1024,
      development: config.isDevelopment,
      websocket: sockets.handlers,
      fetch(request, server) {
        const { pathname } = new URL(request.url);
        const upgraded = config.has("realtime")
          ? sockets.upgrade(request, server)
          : null;
        if (upgraded !== null) return upgraded;
        if (app) return app.hono.fetch(request, server);
        return pathname === "/healthz"
          ? Response.json({ ok: true })
          : new Response("Not found", { status: 404 });
      },
    });
    sockets.attach(server);

    // The dashboard on its own port, which Cilica Cloud keeps internal (plan §13)
    const adminPort = config.env.CILICA_ADMIN_ENABLED
      ? config.env.CILICA_ADMIN_PORT
      : undefined;
    if (app && adminPort !== undefined) {
      const adminServer = Bun.serve({
        hostname: config.env.CILICA_HOST,
        port: adminPort,
        development: config.isDevelopment,
        fetch: (request, server) => app.hono.fetch(request, server),
      });
      logger.info("dashboard listening", { url: adminServer.url.href });
      stoppers.push(() => adminServer.stop());
    }

    // A fresh server prints a one-time code for creating its owner
    const setupCode = await new Setup(services).issueCode();
    if (setupCode)
      logger.warn(
        "this server has no owner yet; open the dashboard and use this setup code",
        {
          setupUrl: new URL(
            `/admin/setup?code=${setupCode}`,
            config.adminOrigin ?? config.publicUrl,
          ).href,
        },
      );
    logger.info("listening", { url: server.url.href });

    // On shutdown, hand sockets off to other nodes first, then stop taking requests
    stoppers.push(async () => {
      await sockets.drain();
      await server.stop();
    });
  }

  // Worker role: background jobs
  if (config.has("worker")) {
    services.outbox.registerWorker(services.mailer);
    await new Housekeeping(services).register();
    services.webhooks.registerWorker();
    services.purge.registerWorker((userId) =>
      services.webhooks.emit("account.deleted", { accountId: userId }),
    );
  }

  // Task-runner role: remote scheduled tasks, each run in a `cilica-task-runner` process
  if (config.has("tasks")) {
    const runner = new TaskRunnerWorker({
      ...services,
      binary: services.runnerBinary,
      tokens: services.jobTokens,
      logger: logger.child({ component: "tasks" }),
      apiUrl: config.runnerApiUrl,
    });
    await runner.register();
    stoppers.push(() => runner.stop());
  }
  if (config.has("worker") || config.has("tasks")) {
    services.queue.start();
    stoppers.push(() => services.queue.stop());
  }

  // Stop gracefully on SIGTERM / SIGINT: finish in-flight work, then close connections
  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info("stopping", { signal });
    await Promise.allSettled(stoppers.map((stop) => stop()));
    await services.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

/** Applies migrations and exits. */
async function migrate(config: Config): Promise<void> {
  const services = await Services.create(config);
  await services.db.migrate(services.logger);
  await services.close();
}

// ---------- Entry ---------- //

const command = process.argv[2] ?? "serve";
try {
  switch (command) {
    case "healthcheck": {
      // Containers without curl use this to check the server is up
      const port = process.env.CILICA_PORT ?? "8080";
      const ok = await fetch(`http://127.0.0.1:${port}/healthz`, {
        signal: AbortSignal.timeout(3000),
      }).then(
        (response) => response.ok,
        () => false,
      );
      process.exit(ok ? 0 : 1);
    }
    case "keygen":
      console.log(
        Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
          "base64",
        ),
      );
      break;
    case "serve":
      await serve(Config.load());
      break;
    case "migrate":
      await migrate(Config.load());
      break;
    case "setup-code": {
      const services = await Services.create(Config.load());
      const code = await new Setup(services).issueCode(true);
      console.log(
        code ??
          "This server already has an owner, so there's nothing to set up.",
      );
      await services.close();
      break;
    }
    default:
      console.error(
        `Unknown command "${command}". Use serve, migrate or keygen.`,
      );
      process.exit(2);
  }
} catch (error) {
  // Settings problems get a readable list instead of a stack trace
  if (error instanceof ConfigError) {
    console.error(error.message);
    process.exit(78);
  }
  throw error;
}
