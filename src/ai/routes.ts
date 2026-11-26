import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "../http/app.ts";
import { HttpError } from "../http/errors.ts";
import type { DeviceEnv } from "../keys/routes.ts";
import type { Services } from "../services.ts";
import { requireDeviceOrJob } from "../tasks/routes.ts";

/** Largest AI request: conversations with images attached can be big. */
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;

/**
 * Lets Anthropic clients sign in the way they already send a key: a session token in `x-api-key`
 * is treated exactly like `Authorization: Bearer`. The header is removed either way, so it never
 * travels further.
 */
const apiKeyAsBearer = createMiddleware<AppEnv>(async (c, next) => {
  const headers = c.req.raw.headers;
  const apiKey = headers.get("x-api-key");
  if (apiKey && !headers.has("authorization"))
    headers.set("authorization", `Bearer ${apiKey}`);
  headers.delete("x-api-key");
  await next();
});

/**
 * The AI gateway's client API (plan §11), for a signed-in registered device
 * (`Authorization: Bearer <session token>` or `x-api-key: <session token>`, and `X-Cilica-Device`),
 * or a running remote task's job token, which acts as the task's owner (plan §12).
 *
 * - `GET /api/v1/ai/models`: every model on offer, with the protocol to reach it through.
 * - `/api/v1/ai/anthropic`: an Anthropic Messages API root (`POST /v1/messages`, `GET /v1/models`).
 * - `/api/v1/ai/openai/v1`: an OpenAI Chat Completions API root (`POST /chat/completions`,
 *   `GET /models`), which also serves Ollama models.
 *
 * Mounted before the other `/api/v1` routes, so the `x-api-key` sign-in is read first.
 */
export function aiRoutes(services: Services): Hono<AppEnv> {
  const { aiProviders, aiGateway } = services;
  const routes = new Hono<DeviceEnv>();
  routes.use("/ai/*", apiKeyAsBearer);
  routes.use("/ai/*", requireDeviceOrJob(services));
  routes.use(
    "/ai/*",
    bodyLimit({
      maxSize: MAX_REQUEST_BYTES,
      onError: () => {
        throw new HttpError(
          413,
          "too_large",
          "That conversation is too large to send. Start a new one, or attach smaller images.",
        );
      },
    }),
  );

  // Every model on offer
  routes.get("/ai/models", async (c) =>
    c.json({ models: await aiProviders.publicModels() }),
  );

  // Anthropic Messages
  routes.get("/ai/anthropic/v1/models", async (c) => {
    const models = await aiProviders.publicModels("anthropic");
    return c.json({
      data: models.map((model) => ({
        type: "model",
        id: model.id,
        display_name: model.displayName,
      })),
      has_more: false,
      first_id: models[0]?.id ?? null,
      last_id: models.at(-1)?.id ?? null,
    });
  });
  routes.post("/ai/anthropic/v1/messages", (c) =>
    aiGateway.relay("anthropic", c.get("user").id, c.req.raw),
  );

  // OpenAI Chat Completions, which Ollama models are reached through too
  routes.get("/ai/openai/v1/models", async (c) => {
    const models = await aiProviders.publicModels("openai");
    return c.json({
      object: "list",
      data: models.map((model) => ({
        id: model.id,
        object: "model",
        owned_by: "cilica",
      })),
    });
  });
  routes.post("/ai/openai/v1/chat/completions", (c) =>
    aiGateway.relay("openai", c.get("user").id, c.req.raw),
  );

  return routes as unknown as Hono<AppEnv>;
}
