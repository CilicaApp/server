import {
  create,
  type DescMessage,
  fromBinary,
  type MessageShape,
  toBinary,
} from "@bufbuild/protobuf";
import type { Context } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { type ActorEnv, requireActor } from "../sharing/actor.ts";
import { HttpError } from "../http/errors.ts";
import type { AppEnv } from "../http/app.ts";
import {
  BlobTicketSchema,
  BlobUploadSchema,
  ChangesSchema,
  DocLogSchema,
  PushRequestSchema,
  PushResponseSchema,
  SnapshotAckSchema,
  SnapshotSchema,
} from "../proto/cilica/sync/v1/sync_pb.ts";
import type { Services } from "../services.ts";
import { DiskBlobStore, UploadRefused } from "../storage/blob-store.ts";

/** Protobuf content type for every sync request and response. */
const PROTOBUF = "application/x-protobuf";

/** Largest protobuf request body (a push of many updates, or a big snapshot). */
const MAX_BODY = 80 * 1024 * 1024;

const uuid = z.uuid();

/** Decodes a protobuf request body, or throws a 400. */
async function decode<T extends DescMessage>(
  schema: T,
  c: Context,
): Promise<MessageShape<T>> {
  if (c.req.header("content-type") !== PROTOBUF)
    throw HttpError.badRequest(`Send ${PROTOBUF}.`);
  try {
    return fromBinary(schema, new Uint8Array(await c.req.arrayBuffer()));
  } catch {
    throw HttpError.badRequest("The request couldn't be read.");
  }
}

/** Encodes a protobuf response. */
export function respond<T extends DescMessage>(
  c: Context,
  schema: T,
  value: MessageShape<T>,
  status: 200 | 201 = 200,
): Response {
  return c.body(toBinary(schema, value), status, {
    "content-type": PROTOBUF,
    "cache-control": "no-store",
  });
}

/** Checks a path or body id is a UUID. */
export function id(value: string | undefined, what = "id"): string {
  const parsed = uuid.safeParse(value);
  if (!parsed.success) throw HttpError.badRequest(`That ${what} isn't valid.`);
  return parsed.data.toLowerCase();
}

/** Reads a non-negative integer query parameter. */
export function count(value: string | undefined, fallback: number): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isSafeInteger(parsed) || parsed < 0)
    throw HttpError.badRequest("A number in the address isn't valid.");
  return parsed;
}

/** A page of a space's changes as the `Changes` message. */
export function changesMessage(
  spaceId: string,
  result: Awaited<ReturnType<Services["sync"]["changes"]>>,
) {
  return create(ChangesSchema, {
    spaceId,
    cursor: BigInt(result.cursor),
    more: result.more,
    records: result.records.map((row) => ({
      id: row.id,
      change: BigInt(row.change),
      envelope: row.envelope,
      tombstone: row.tombstone,
    })),
    docs: result.docs.map((row) => ({
      docId: row.docId,
      seq: BigInt(row.seq),
      snapshotSeq: BigInt(row.snapshotSeq),
      change: BigInt(row.change),
      deleted: row.deleted,
    })),
  });
}

/** A page of a document's log as the `DocLog` message. */
export function docLogMessage(
  log: Awaited<ReturnType<Services["sync"]["docLog"]>>,
) {
  return create(DocLogSchema, {
    docId: log.docId,
    more: log.more,
    snapshot: log.snapshot
      ? {
          docId: log.docId,
          seq: BigInt(log.snapshot.seq),
          envelope: log.snapshot.envelope,
        }
      : undefined,
    updates: log.updates.map((update) => ({
      seq: BigInt(update.seq),
      envelope: update.envelope,
    })),
  });
}

/**
 * The sync API (plan §8), protobuf over HTTPS. Every route needs a registered device; see
 * `proto/cilica/sync/v1/sync.proto` for the shapes.
 */
export function syncRoutes(services: Services): Hono<AppEnv> {
  const sync = services.sync;
  const routes = new Hono<ActorEnv>();

  routes.use(
    "*",
    bodyLimit({
      maxSize: MAX_BODY,
      onError: () => {
        throw new HttpError(
          413,
          "too_large",
          "That's too much to sync at once. Send it in smaller pieces.",
        );
      },
    }),
  );
  routes.use("*", requireActor(services));
  const actor = (c: Context<ActorEnv>) => c.get("actor");

  // Push records and document updates
  routes.post("/push", async (c) => {
    const request = await decode(PushRequestSchema, c);
    const result = await sync.push(
      actor(c),
      id(request.spaceId, "space"),
      request.records.map((record) => ({
        id: id(record.id, "record"),
        baseChange: Number(record.baseChange),
        envelope: record.envelope,
        tombstone: record.tombstone,
      })),
      request.docs.map((doc) => ({
        docId: id(doc.docId, "note"),
        envelopes: doc.envelopes,
      })),
    );
    return respond(
      c,
      PushResponseSchema,
      create(PushResponseSchema, {
        change: BigInt(result.change),
        records: result.records.map((record) =>
          "change" in record
            ? {
                id: record.id,
                outcome: {
                  case: "change" as const,
                  value: BigInt(record.change),
                },
              }
            : {
                id: record.id,
                outcome: {
                  case: "current" as const,
                  value: {
                    id: record.id,
                    change: BigInt(record.current.change),
                    envelope: record.current.envelope,
                    tombstone: record.current.tombstone,
                  },
                },
              },
        ),
        docs: result.docs.map((doc) => ({
          docId: doc.docId,
          firstSeq: BigInt(doc.firstSeq),
          lastSeq: BigInt(doc.lastSeq),
        })),
      }),
    );
  });

  // What changed in a space
  routes.get("/spaces/:space/changes", async (c) => {
    const spaceId = id(c.req.param("space"), "space");
    const result = await sync.changes(
      actor(c),
      spaceId,
      count(c.req.query("since"), 0),
      count(c.req.query("limit"), 500),
    );
    return respond(c, ChangesSchema, changesMessage(spaceId, result));
  });

  // A document's log
  routes.get("/docs/:doc", async (c) => {
    const log = await sync.docLog(
      actor(c),
      id(c.req.param("doc"), "note"),
      count(c.req.query("after"), 0),
    );
    return respond(c, DocLogSchema, docLogMessage(log));
  });

  // Compaction and deletion
  routes.post("/docs/:doc/snapshot", async (c) => {
    const docId = id(c.req.param("doc"), "note");
    const snapshot = await decode(SnapshotSchema, c);
    const seq = await sync.snapshot(
      actor(c),
      docId,
      Number(snapshot.seq),
      snapshot.envelope,
    );
    return respond(
      c,
      SnapshotAckSchema,
      create(SnapshotAckSchema, { docId, seq: BigInt(seq) }),
    );
  });
  routes.delete("/docs/:doc", async (c) => {
    await sync.deleteDoc(actor(c), id(c.req.param("doc"), "note"));
    return c.body(null, 204);
  });

  // Blobs: get a ticket, upload to it, then confirm
  routes.post("/blobs", async (c) => {
    const upload = await decode(BlobUploadSchema, c);
    const blobId = id(upload.blobId, "file");
    const ticket = await sync.startBlobUpload(
      actor(c),
      id(upload.spaceId, "space"),
      blobId,
      Number(upload.size),
    );
    return respond(
      c,
      BlobTicketSchema,
      create(BlobTicketSchema, {
        blobId,
        url: ticket.url,
        method: ticket.method,
        headers: ticket.headers,
        size: upload.size,
      }),
      201,
    );
  });
  routes.post("/blobs/:blob/complete", async (c) => {
    await sync.finishBlobUpload(actor(c), id(c.req.param("blob"), "file"));
    return c.body(null, 204);
  });
  routes.get("/blobs/:blob", async (c) => {
    const blobId = id(c.req.param("blob"), "file");
    const ticket = await sync.blobDownload(actor(c), blobId);
    return respond(
      c,
      BlobTicketSchema,
      create(BlobTicketSchema, {
        blobId,
        url: ticket.url,
        method: ticket.method,
        headers: ticket.headers,
        size: BigInt(ticket.size),
      }),
    );
  });

  return routes as unknown as Hono<AppEnv>;
}

/**
 * The disk store's upload and download endpoint, mounted at `/blob-data` when blobs
 * live on disk. Links carry their own signature instead of a session, expire, and cut uploads off
 * at the declared size. A finished upload is never replaced.
 */
export function diskBlobRoutes(disk: DiskBlobStore): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const keyOf = (c: Context) => c.req.path.split("/blob-data/")[1] ?? "";

  routes.put("/*", async (c) => {
    const link = disk.verifyLink(
      "PUT",
      keyOf(c),
      new URL(c.req.url).searchParams,
    );
    if (!link)
      throw HttpError.forbidden(
        "This upload link has expired. Start the upload again.",
      );
    if (!c.req.raw.body) throw HttpError.badRequest("The upload is empty.");
    await disk
      .receive(link.key, c.req.raw.body, link.maxBytes)
      .catch((error) => {
        if (!(error instanceof UploadRefused)) throw error;
        throw error.reason === "exists"
          ? HttpError.conflict(
              "That file is already uploaded. Confirm the upload instead.",
              "blob_exists",
            )
          : new HttpError(
              413,
              "too_large",
              "The file is larger than declared.",
            );
      });
    return c.body(null, 204);
  });

  routes.get("/*", async (c) => {
    const link = disk.verifyLink(
      "GET",
      keyOf(c),
      new URL(c.req.url).searchParams,
    );
    if (!link)
      throw HttpError.forbidden(
        "This download link has expired. Ask for the file again.",
      );
    const file = Bun.file(disk.path(link.key));
    if (!(await file.exists())) throw HttpError.notFound();
    return new Response(file, {
      headers: {
        "content-type": "application/octet-stream",
        "cache-control": "private, max-age=600",
      },
    });
  });

  return routes;
}
