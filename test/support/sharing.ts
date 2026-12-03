/**
 * Shared notes for tests: starting to share as an owner's device, adding someone with their key,
 * and pushing a note-body update the way a device does.
 */
import { expect } from "bun:test";
import { create, toBinary } from "@bufbuild/protobuf";
import { KIND } from "../../src/crypto/envelope.ts";
import { PushRequestSchema } from "../../src/proto/cilica/sync/v1/sync_pb.ts";
import { body } from "../harness.ts";
import type { ReadyAccount } from "./accounts.ts";
import { envelope, grant } from "./client-keys.ts";
import type { ApiCall } from "./realtime.ts";

/** The content type of the sync API. */
export const PROTOBUF = { "content-type": "application/x-protobuf" };

/** Starts sharing a note as `owner`: a new space with its epoch-0 owner grant. */
export async function share(owner: ReadyAccount): Promise<string> {
  const spaceId = Bun.randomUUIDv7();
  const ownerGrant = await grant(
    owner.deviceKey,
    owner.deviceId,
    spaceId,
    0,
    owner.userId,
  );
  const response = await owner.api("/shares", {
    method: "POST",
    json: {
      spaceId,
      grant: { wrapped: ownerGrant.wrapped, signature: ownerGrant.signature },
    },
  });
  expect(response.status).toBe(201);
  return spaceId;
}

/** Pushes one note-body update as `call` (a device or a link session), written by `author`. */
export function pushDoc(
  call: ApiCall,
  spaceId: string,
  docId: string,
  author: string,
  epoch = 0,
) {
  return call("/sync/push", {
    method: "POST",
    headers: PROTOBUF,
    body: toBinary(
      PushRequestSchema,
      create(PushRequestSchema, {
        spaceId,
        docs: [
          {
            docId,
            envelopes: [
              envelope({
                kind: KIND.docUpdate,
                spaceId,
                epoch,
                objectId: docId,
                deviceId: author,
              }),
            ],
          },
        ],
      }),
    ),
  });
}

/** Adds `member` to the owner's space with `role`, and wraps the key for them at `epoch`. */
export async function addMember(
  owner: ReadyAccount,
  spaceId: string,
  member: ReadyAccount,
  role: number,
  epoch = 0,
) {
  const added = await owner.api(`/shares/${spaceId}/people`, {
    method: "POST",
    json: { email: member.email, role },
  });
  expect(added.status).toBe(201);
  expect((await body(added)).member.userId).toBe(member.userId);
  const granted = await owner.api(
    `/shares/${spaceId}/people/${member.userId}/grant`,
    {
      method: "POST",
      json: {
        ...(await grant(
          owner.deviceKey,
          owner.deviceId,
          spaceId,
          epoch,
          member.userId,
          role,
        )),
        epoch,
      },
    },
  );
  expect(granted.status).toBe(200);
}
