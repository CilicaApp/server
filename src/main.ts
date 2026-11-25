/**
 * The `cilica-server` command.
 *
 *   cilica-server serve     Run the roles in CILICA_ROLES (default: all of them)
 *   cilica-server migrate   Apply database migrations and exit
 *   cilica-server keygen    Print a new random master key
 */
import { Config, ConfigError } from "./config.ts";
import { HttpApp } from "./http/app.ts";
import { Services } from "./services.ts";

// ---------- Commands ---------- //

/** Runs the configured roles until the process is told to stop. */
async function serve(config: Config): Promise<void> {
  const services = await Services.create(config);
  const { logger } = services;
  logger.info("starting cilica server", config.describe());

  // Self-hosted servers migrate on start; Cilica Cloud runs `migrate` as its own deploy step
  if (config.env.CILICA_MIGRATE_ON_START) await services.db.migrate(logger);

  // API role: HTTP
  const stoppers: Array<() => Promise<void>> = [];
  if (config.has("api")) {
    const app = new HttpApp(services);
    const server = Bun.serve({
      hostname: config.env.CILICA_HOST,
      port: config.env.CILICA_PORT,
      fetch: app.hono.fetch,
      maxRequestBodySize: 512 * 1024 * 1024,
      development: config.isDevelopment,
    });
    logger.info("http listening", { url: server.url.href });
    stoppers.push(async () => server.stop());
  }

  // Worker role: background jobs
  if (config.has("worker")) {
    services.outbox.registerWorker(services.mailer);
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
