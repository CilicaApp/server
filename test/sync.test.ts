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
    const tight = await readyAccount(server);
    await services.db.primary
      .insert(plan)
      .values({
        id: "test-tiny",
        name: "Tiny",
        features: { sync: true },
        quotas: { storageBytes: 1000 },
      })
      .onConflictDoNothing();
    await services.db.primary.insert(entitlement).values({
      subjectType: "user",
      subjectId: tight.userId,
      planId: "test-tiny",
      source: "test",
    });
    const ticket = await call(
      "/blobs",
      BlobUploadSchema,
      { blobId: Bun.randomUUIDv7(), spaceId: tight.spaceId, size: 5000n },
      BlobTicketSchema,
      tight,
    );
    expect(ticket.status).toBe(507);
  });
});
