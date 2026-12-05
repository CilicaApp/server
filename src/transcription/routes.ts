import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppEnv } from "../http/app.ts";
import { HttpError } from "../http/errors.ts";
import { requireSession } from "../http/session.ts";
import { type DeviceEnv, requireDevice } from "../keys/routes.ts";
import type { Services } from "../services.ts";

/** Largest file accepted for transcription, matching OpenAI's own limit. */
const MAX_FILE_BYTES = 25 * 1024 * 1024;

/**
 * Cloud transcription's HTTP side (plan §11), for a signed-in registered device:
 *
 * - `POST /api/v1/transcribe/ticket`: a one-minute ticket for opening a live stream at
 *   `/api/v1/transcribe/stream`, and which provider protocol to speak on it.
 * - `POST /api/v1/transcribe/file`: one OpenAI-style file transcription.
 *
 * The stream itself is a WebSocket served by the listener's socket router, like realtime.
 */
export function transcriptionRoutes(services: Services): Hono<AppEnv> {
  const routes = new Hono<DeviceEnv>();
  routes.use("*", requireSession(services.auth));
  routes.use("*", requireDevice(services));

  // A ticket for a live stream
  routes.post("/ticket", async (c) =>
    c.json(
      await services.transcription.ticket({
        userId: c.get("user").id,
        deviceId: c.get("deviceId"),
        sessionId: c.get("sessionId"),
      }),
    ),
  );

  // One file
  routes.post(
    "/file",
    bodyLimit({
      maxSize: MAX_FILE_BYTES,
      onError: () => {
        throw new HttpError(
          413,
          "too_large",
          "That recording is too large to transcribe in one piece. Send it in shorter parts.",
        );
      },
    }),
    (c) => services.transcription.transcribeFile(c.get("user").id, c.req.raw),
  );

  return routes as unknown as Hono<AppEnv>;
}
