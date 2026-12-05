import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  create,
  fromBinary,
  type DescMessage,
  type MessageInitShape,
  toBinary,
} from "@bufbuild/protobuf";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { KIND } from "../src/crypto/envelope.ts";
import { entitlement, plan } from "../src/db/schema/index.ts";
import {
  BlobTicketSchema,
  BlobUploadSchema,
  ChangesSchema,
  DocLogSchema,
  PushRequestSchema,
  PushResponseSchema,
  SnapshotAckSchema,
  SnapshotSchema,
} from "../src/proto/cilica/sync/v1/sync_pb.ts";
import type { BlobStore, BlobTicket } from "../src/storage/blob-store.ts";
import {
  BLOB_CHECK_QUEUE,
  blobKey,
  PENDING_UPLOAD_MS,
  Sync,
} from "../src/sync/sync.ts";
import { createTestServer } from "./harness.ts";
import { type ReadyAccount, readyAccount } from "./support/accounts.ts";
import { envelope, random } from "./support/client-keys.ts";

const server = await createTestServer({
  CILICA_STORAGE_DIR: mkdtempSync(join(tmpdir(), "cilica-test-blobs-")),
});
const { services } = server;
afterAll(() => services.close());

let me: ReadyAccount;
beforeAll(async () => {
  me = await readyAccount(server);
});

/** Sends a protobuf request as `me` and decodes the protobuf response. */
async function call<Req extends DescMessage, Res extends DescMessage>(
  path: string,
  schema: Req,
  body: MessageInitShape<Req>,
  response: Res,
  account = me,
) {
  const res = await account.api(`/sync${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-protobuf" },
    body: toBinary(schema, create(schema, body)),
  });
  return {
    status: res.status,
    body:
      res.ok && res.status !== 204
        ? fromBinary(response, new Uint8Array(await res.arrayBuffer()))
        : await res.text(),
  };
}

/** GETs a protobuf resource as `me`. */
async function get<Res extends DescMessage>(
  path: string,
  response: Res,
  account = me,
) {
  const res = await account.api(`/sync${path}`);
  return {
    status: res.status,
    body: res.ok
      ? fromBinary(response, new Uint8Array(await res.arrayBuffer()))
      : undefined,
  };
}

/** An envelope from `me`'s device in `me`'s personal space. */
const sealed = (kind: number, objectId: string, bodyBytes?: number) =>
  envelope({
    kind,
    spaceId: me.spaceId,
    epoch: 0,
    objectId,
    deviceId: me.deviceId,
    bodyBytes,
  });

describe("records", () => {
  test("writes are compare-and-set and show up in changes", async () => {
    const id = Bun.randomUUIDv7();
    const first = await call(
      "/push",
      PushRequestSchema,
      {
        spaceId: me.spaceId,
        records: [{ id, baseChange: 0n, envelope: sealed(KIND.record, id) }],
      },
      PushResponseSchema,
    );
    expect(first.status).toBe(200);
    const written = (
      first.body as {
        records: Array<{ outcome: { case: string; value: bigint } }>;
      }
    ).records[0]!;
    expect(written.outcome.case).toBe("change");

    // A write from a stale copy gets the current version back
    const stale = await call(
      "/push",
      PushRequestSchema,
      {
        spaceId: me.spaceId,
        records: [{ id, baseChange: 0n, envelope: sealed(KIND.record, id) }],
      },
      PushResponseSchema,
    );
    const refused = (
      stale.body as {
        records: Array<{
          outcome: { case: string; value: { change: bigint } };
        }>;
      }
    ).records[0]!;
    expect(refused.outcome.case).toBe("current");
    expect(refused.outcome.value.change).toBe(written.outcome.value);

    // Pulling from the start includes it
    const changes = await get(
      `/spaces/${me.spaceId}/changes?since=0`,
      ChangesSchema,
    );
    expect(changes.body!.records.map((record) => record.id)).toContain(id);
    expect(changes.body!.cursor).toBeGreaterThan(0n);
  });

  test("envelopes must match the space, item and device they're sent as", async () => {
    const id = Bun.randomUUIDv7();
    const wrongObject = await call(
      "/push",
      PushRequestSchema,
      {
        spaceId: me.spaceId,
        records: [
          {
            id,
            baseChange: 0n,
            envelope: sealed(KIND.record, Bun.randomUUIDv7()),
          },
        ],
      },
      PushResponseSchema,
    );
    expect(wrongObject.status).toBe(400);
    const futureEpoch = envelope({
      kind: KIND.record,
      spaceId: me.spaceId,
      epoch: 5,
      objectId: id,
      deviceId: me.deviceId,
    });
    const wrongEpoch = await call(
      "/push",
      PushRequestSchema,
      {
        spaceId: me.spaceId,
        records: [{ id, baseChange: 0n, envelope: futureEpoch }],
      },
      PushResponseSchema,
    );
    expect(wrongEpoch.status).toBe(400);
  });

  test("other people's spaces look like they don't exist", async () => {
    const other = await readyAccount(server);
    const id = Bun.randomUUIDv7();
    const attempt = await call(
      "/push",
      PushRequestSchema,
      {
        spaceId: other.spaceId,
        records: [{ id, baseChange: 0n, envelope: sealed(KIND.record, id) }],
      },
      PushResponseSchema,
    );
    expect(attempt.status).toBe(404);
    expect(
      (await get(`/spaces/${other.spaceId}/changes`, ChangesSchema)).status,
    ).toBe(404);
  });
});

describe("documents", () => {
  test("appends get sequence numbers, and snapshots compact the log", async () => {
    const docId = Bun.randomUUIDv7();
    const updates = [
      sealed(KIND.docUpdate, docId),
      sealed(KIND.docUpdate, docId),
      sealed(KIND.docUpdate, docId),
    ];
    const pushed = await call(
      "/push",
      PushRequestSchema,
      { spaceId: me.spaceId, docs: [{ docId, envelopes: updates }] },
      PushResponseSchema,
    );
    const result = (
      pushed.body as { docs: Array<{ firstSeq: bigint; lastSeq: bigint }> }
    ).docs[0]!;
    expect([result.firstSeq, result.lastSeq]).toEqual([1n, 3n]);

    // Reading after seq 1 gives 2 and 3
    const log = await get(`/docs/${docId}?after=1`, DocLogSchema);
    expect(log.body!.updates.map((update) => update.seq)).toEqual([2n, 3n]);

    // A snapshot through 2 drops 1 and 2; a device behind it gets the snapshot then 3
    const ack = await call(
      `/docs/${docId}/snapshot`,
      SnapshotSchema,
      { docId, seq: 2n, envelope: sealed(KIND.snapshot, docId, 2048) },
      SnapshotAckSchema,
    );
    expect((ack.body as { seq: bigint }).seq).toBe(2n);
    const fresh = await get(`/docs/${docId}?after=0`, DocLogSchema);
    expect(fresh.body!.snapshot?.seq).toBe(2n);
    expect(fresh.body!.updates.map((update) => update.seq)).toEqual([3n]);

    // A snapshot can't claim updates the server doesn't have
    const ahead = await call(
      `/docs/${docId}/snapshot`,
      SnapshotSchema,
      { docId, seq: 9n, envelope: sealed(KIND.snapshot, docId) },
      SnapshotAckSchema,
    );
    expect(ahead.status).toBe(400);
  });

  test("large snapshots go to blob storage and read back the same", async () => {
    const docId = Bun.randomUUIDv7();
    await call(
      "/push",
      PushRequestSchema,
      {
        spaceId: me.spaceId,
        docs: [{ docId, envelopes: [sealed(KIND.docUpdate, docId)] }],
      },
      PushResponseSchema,
    );
    const big = sealed(KIND.snapshot, docId, 300 * 1024);
    await call(
      `/docs/${docId}/snapshot`,
      SnapshotSchema,
      { docId, seq: 1n, envelope: big },
      SnapshotAckSchema,
    );
    const log = await get(`/docs/${docId}?after=0`, DocLogSchema);
    expect(
      Buffer.from(log.body!.snapshot!.envelope).equals(Buffer.from(big)),
    ).toBeTrue();
  });

  test("deleting a note body reaches other devices as a deleted head", async () => {
    const docId = Bun.randomUUIDv7();
    const pushed = await call(
      "/push",
      PushRequestSchema,
      {
        spaceId: me.spaceId,
        docs: [{ docId, envelopes: [sealed(KIND.docUpdate, docId)] }],
      },
      PushResponseSchema,
    );
    const before = (pushed.body as { change: bigint }).change;
    expect(
      (await me.api(`/sync/docs/${docId}`, { method: "DELETE" })).status,
    ).toBe(204);
    const changes = await get(
      `/spaces/${me.spaceId}/changes?since=${before}`,
      ChangesSchema,
    );
    expect(
      changes.body!.docs.find((doc) => doc.docId === docId)?.deleted,
    ).toBeTrue();
  });

  test("a deleted and revived note reads back without its old snapshot", async () => {
    // Snapshot a note, then delete it
    const docId = Bun.randomUUIDv7();
    const push = (envelopes: Uint8Array[]) =>
      call(
        "/push",
        PushRequestSchema,
        { spaceId: me.spaceId, docs: [{ docId, envelopes }] },
        PushResponseSchema,
      );
    await push([sealed(KIND.docUpdate, docId), sealed(KIND.docUpdate, docId)]);
    await call(
      `/docs/${docId}/snapshot`,
      SnapshotSchema,
      { docId, seq: 2n, envelope: sealed(KIND.snapshot, docId) },
      SnapshotAckSchema,
    );
    await me.api(`/sync/docs/${docId}`, { method: "DELETE" });

    // Reviving it and reading from the start gives the new updates, no empty snapshot
    await push([sealed(KIND.docUpdate, docId)]);
    const log = await get(`/docs/${docId}?after=0`, DocLogSchema);
    expect(log.status).toBe(200);
    expect(log.body!.snapshot).toBeUndefined();
    expect(log.body!.updates.length).toBe(1);
  });
});

describe("blobs", () => {
  test("upload to the ticket, confirm, then download", async () => {
    const blobId = Bun.randomUUIDv7();
    const bytes = random(5000);
    const ticket = await call(
      "/blobs",
      BlobUploadSchema,
      { blobId, spaceId: me.spaceId, size: BigInt(bytes.byteLength) },
      BlobTicketSchema,
    );
    expect(ticket.status).toBe(201);
    const { url, method } = ticket.body as { url: string; method: string };

    // The signed link takes the bytes without a session
    const put = await server.app.hono.fetch(
      new Request(url, { method, body: bytes }),
    );
    expect(put.status).toBe(204);
    expect(
      (await me.api(`/sync/blobs/${blobId}/complete`, { method: "POST" }))
        .status,
    ).toBe(204);

    const download = await get(`/blobs/${blobId}`, BlobTicketSchema);
    const fetched = await server.app.hono.fetch(
      new Request(download.body!.url),
    );
    expect(
      Buffer.from(await fetched.arrayBuffer()).equals(Buffer.from(bytes)),
    ).toBeTrue();
  });

  test("an upload larger than declared is cut off", async () => {
    const blobId = Bun.randomUUIDv7();
    const ticket = await call(
      "/blobs",
      BlobUploadSchema,
      { blobId, spaceId: me.spaceId, size: 100n },
      BlobTicketSchema,
    );
    const { url } = ticket.body as { url: string };
    const put = await server.app.hono.fetch(
      new Request(url, { method: "PUT", body: random(5000) }),
    );
    expect(put.status).toBe(413);
  });

  test("a finished upload can't be replaced through its link", async () => {
    const original = random(100);
    const upload = await startUpload(me, 100);
    const put = (body: Uint8Array) =>
      server.app.hono.fetch(new Request(upload.url, { method: "PUT", body }));
    expect((await put(original)).status).toBe(204);
    expect(
      (
        await me.api(`/sync/blobs/${upload.blobId}/complete`, {
          method: "POST",
        })
      ).status,
    ).toBe(204);

    // The link is still within its lifetime, but the bytes are final
    const again = await put(random(100));
    expect(again.status).toBe(409);
    expect(
      ((await again.json()) as { error: { code: string } }).error.code,
    ).toBe("blob_exists");
    const download = await get(`/blobs/${upload.blobId}`, BlobTicketSchema);
    const fetched = await server.app.hono.fetch(
      new Request(download.body!.url),
    );
    expect(
      Buffer.from(await fetched.arrayBuffer()).equals(Buffer.from(original)),
    ).toBeTrue();
  });

  test("of two uploads racing to one link, only one lands", async () => {
    const upload = await startUpload(me, 4000);
    const results = await Promise.all(
      [random(4000), random(4000)].map((body) =>
        server.app.hono.fetch(new Request(upload.url, { method: "PUT", body })),
      ),
    );
    expect(results.map((res) => res.status).sort()).toEqual([204, 409]);
  });

  test("tampered links are refused", async () => {
    const blobId = Bun.randomUUIDv7();
    const ticket = await call(
      "/blobs",
      BlobUploadSchema,
      { blobId, spaceId: me.spaceId, size: 10n },
      BlobTicketSchema,
    );
    const url = new URL((ticket.body as { url: string }).url);
    url.searchParams.set("max", "999999999");
    expect(
      (
        await server.app.hono.fetch(
          new Request(url.href, { method: "PUT", body: random(10) }),
        )
      ).status,
    ).toBe(403);
  });
});

/** An account on a plan with `storageBytes` of room. */
async function accountWithRoom(storageBytes: number): Promise<ReadyAccount> {
  const account = await readyAccount(server);
  const planId = `test-room-${storageBytes}`;
  await services.db.primary
    .insert(plan)
    .values({
      id: planId,
      name: "Room",
      features: { sync: true },
      quotas: { storageBytes },
    })
    .onConflictDoNothing();
  await services.db.primary.insert(entitlement).values({
    subjectType: "user",
    subjectId: account.userId,
    planId,
    source: "test",
  });
  return account;
}

/** Starts a blob upload as `account`, returning the status and, on success, the ticket URL. */
async function startUpload(
  account: ReadyAccount,
  size: number,
  blobId = Bun.randomUUIDv7(),
) {
  const ticket = await call(
    "/blobs",
    BlobUploadSchema,
    { blobId, spaceId: account.spaceId, size: BigInt(size) },
    BlobTicketSchema,
    account,
  );
  return {
    blobId,
    status: ticket.status,
    url: (ticket.body as { url?: string }).url ?? "",
    body: ticket.body,
  };
}

describe("blob storage that can't guard uploads", () => {
  /** Like S3: links can't cap an upload's size or stop it being replaced. */
  class OpenStore implements BlobStore {
    readonly guardsUploads = false;
    readonly objects = new Map<string, Uint8Array>();
    async uploadTicket(): Promise<BlobTicket> {
      return { url: "https://storage.test/put", method: "PUT", headers: {} };
    }
    async downloadTicket(): Promise<BlobTicket> {
      return { url: "https://storage.test/get", method: "GET", headers: {} };
    }
    async size(key: string) {
      return this.objects.get(key)?.byteLength ?? null;
    }
    async read(key: string) {
      return this.objects.get(key)!;
    }
    async write(key: string, data: Uint8Array) {
      this.objects.set(key, data);
    }
    async delete(key: string) {
      this.objects.delete(key);
    }
  }
  const store = new OpenStore();
  const sync = new Sync(
    services.db,
    services.entitlements,
    store,
    services.queue,
  );
  const actor = () => ({ userId: me.userId, deviceId: me.deviceId });

  test("each upload link queues checks for after it expires and after the longest upload", async () => {
    const blobId = Bun.randomUUIDv7();
    await sync.startBlobUpload(actor(), me.spaceId, blobId, 10);
    const queued = await services.db.sql`
      SELECT run_at FROM job WHERE queue = ${BLOB_CHECK_QUEUE} AND payload->>'blobId' = ${blobId}
      ORDER BY run_at`;
    const after = queued.map(
      (row: { run_at: string }) => new Date(row.run_at).getTime() - Date.now(),
    );
    expect(after.length).toBe(2);
    expect(after[0]).toBeGreaterThan(15 * 60 * 1000);
    expect(after[1]).toBeGreaterThan(PENDING_UPLOAD_MS - 60_000);
  });

  test("a pending upload larger than declared loses its bytes", async () => {
    const blobId = Bun.randomUUIDv7();
    await sync.startBlobUpload(actor(), me.spaceId, blobId, 10);
    await store.write(blobKey(me.spaceId, blobId), random(5000));
    expect(await sync.checkBlob({ blobId, spaceId: me.spaceId })).toBe(
      "oversized",
    );
    expect(await store.size(blobKey(me.spaceId, blobId))).toBeNull();
  });

  test("a stored blob replaced through its link is removed and uncounted", async () => {
    const blobId = Bun.randomUUIDv7();
    const key = blobKey(me.spaceId, blobId);
    await sync.startBlobUpload(actor(), me.spaceId, blobId, 10);
    await store.write(key, random(10));
    const before = await sync.storageUsed(me.userId);
    await sync.finishBlobUpload(actor(), blobId);
    expect(await sync.storageUsed(me.userId)).toBe(before + 10);

    // Unchanged, it stays
    expect(await sync.checkBlob({ blobId, spaceId: me.spaceId })).toBeNull();

    // Replaced with more bytes while the link was still open, it goes
    await store.write(key, random(5000));
    expect(await sync.checkBlob({ blobId, spaceId: me.spaceId })).toBe(
      "replaced",
    );
    expect(await sync.storageUsed(me.userId)).toBe(before);
    expect(await store.size(key)).toBeNull();
    await expect(sync.blobDownload(actor(), blobId)).rejects.toThrow();
  });

  test("bytes that land after their upload was swept are removed later", async () => {
    const blobId = Bun.randomUUIDv7();
    const key = blobKey(me.spaceId, blobId);
    await sync.startBlobUpload(actor(), me.spaceId, blobId, 10);
    await ageUpload(blobId);
    await sync.sweepPendingBlobs();

    // A late upload through a link handed out before the sweep, then its check
    await store.write(key, random(10));
    const [queued] = await services.db.sql`
      SELECT run_at FROM job WHERE queue = ${BLOB_CHECK_QUEUE}
        AND payload->>'blobId' = ${blobId} AND payload->>'spaceId' = ${me.spaceId}
      ORDER BY run_at DESC LIMIT 1`;
    expect(new Date(queued.run_at).getTime()).toBeGreaterThan(
      Date.now() + PENDING_UPLOAD_MS - 60_000,
    );
    expect(await sync.checkBlob({ blobId, spaceId: me.spaceId })).toBe(
      "orphaned",
    );
    expect(await store.size(key)).toBeNull();
  });
});

/** Makes a pending upload look as old as the sweep's limit. */
async function ageUpload(blobId: string) {
  await services.db.sql`
    UPDATE sync_blob SET created_at = now() - interval '7 hours' WHERE id = ${blobId}`;
}

describe("plans", () => {
  test("without sync in the plan, writes are refused but reads still work", async () => {
    const nosync = await readyAccount(server);
    await services.db.primary
      .insert(plan)
      .values({ id: "test-local", name: "Local", features: {} })
      .onConflictDoNothing();
    await services.db.primary.insert(entitlement).values({
      subjectType: "user",
      subjectId: nosync.userId,
      planId: "test-local",
      source: "test",
    });
    const id = Bun.randomUUIDv7();
    const push = await call(
      "/push",
      PushRequestSchema,
      {
        spaceId: nosync.spaceId,
        records: [
          {
            id,
            baseChange: 0n,
            envelope: envelope({
              kind: KIND.record,
              spaceId: nosync.spaceId,
              epoch: 0,
              objectId: id,
              deviceId: nosync.deviceId,
            }),
          },
        ],
      },
      PushResponseSchema,
      nosync,
    );
    expect(push.status).toBe(402);
    expect(
      (await get(`/spaces/${nosync.spaceId}/changes`, ChangesSchema, nosync))
        .status,
    ).toBe(200);
  });

  test("over the storage quota, new files are refused", async () => {
    const tight = await accountWithRoom(1000);
    expect((await startUpload(tight, 5000)).status).toBe(507);
  });

  test("uploads not yet confirmed hold their room", async () => {
    const account = await accountWithRoom(1000);
    const first = await startUpload(account, 600);
    expect(first.status).toBe(201);
    expect((await startUpload(account, 600)).status).toBe(507);

    // A retry of the same upload keeps its one reservation
    expect((await startUpload(account, 600, first.blobId)).status).toBe(201);
    expect((await startUpload(account, 400)).status).toBe(201);
  });

  test("a retry must declare the size it reserved", async () => {
    const account = await accountWithRoom(1000);
    const first = await startUpload(account, 100);
    const changed = await startUpload(account, 200, first.blobId);
    expect(changed.status).toBe(409);
    expect(String(changed.body)).toContain("blob_changed");
  });

  test("an unfinished upload stops holding room once swept, and its retry starts afresh", async () => {
    const account = await accountWithRoom(1000);
    const first = await startUpload(account, 600);
    await ageUpload(first.blobId);

    // Not yet swept: still held
    expect((await startUpload(account, 600)).status).toBe(507);

    // Swept: the room is free, and the same id can be uploaded again from the start
    await services.sync.sweepPendingBlobs();
    const retry = await startUpload(account, 600, first.blobId);
    expect(retry.status).toBe(201);
    const put = await server.app.hono.fetch(
      new Request(retry.url, { method: "PUT", body: random(600) }),
    );
    expect(put.status).toBe(204);
    expect(
      (
        await account.api(`/sync/blobs/${first.blobId}/complete`, {
          method: "POST",
        })
      ).status,
    ).toBe(204);
  });

  test("uploads started together can't overrun the quota between them", async () => {
    const account = await accountWithRoom(1000);
    const statuses = await Promise.all(
      Array.from({ length: 8 }, () => startUpload(account, 300)),
    ).then((results) => results.map((result) => result.status));
    expect(statuses.filter((status) => status === 201).length).toBe(3);
    expect(statuses.filter((status) => status === 507).length).toBe(5);
  });
});
