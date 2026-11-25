/**
 * Reads the plaintext header of a content envelope (`Cilica/docs/sync/crypto.md` §7) without
 * opening the encrypted body, which the server can't do. The header says which space, epoch,
 * object and device an envelope claims to belong to, and the server refuses envelopes whose
 * claims don't match the request they arrive in.
 */

/** Envelope kinds. */
export const KIND = {
  docUpdate: 1,
  snapshot: 2,
  record: 3,
  presence: 4,
} as const;
export type EnvelopeKind = (typeof KIND)[keyof typeof KIND];

/** The parsed header. */
export interface EnvelopeHeader {
  kind: number;
  spaceId: string;
  epoch: number;
  objectId: string;
  authorDeviceId: string;
}

/** Header (54) + nonce (24) + Poly1305 tag (16) + signature (64). */
const MIN_LENGTH = 54 + 24 + 16 + 64;

/** Formats 16 bytes as a lowercase UUID string. */
function uuid(bytes: Uint8Array): string {
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Parses an envelope's header, or returns `null` if it isn't a v1 envelope. */
export function readEnvelopeHeader(
  envelope: Uint8Array,
): EnvelopeHeader | null {
  if (envelope.byteLength < MIN_LENGTH || envelope[0] !== 1) return null;
  const view = new DataView(
    envelope.buffer,
    envelope.byteOffset,
    envelope.byteLength,
  );
  return {
    kind: envelope[1]!,
    spaceId: uuid(envelope.subarray(2, 18)),
    epoch: view.getUint32(18),
    objectId: uuid(envelope.subarray(22, 38)),
    authorDeviceId: uuid(envelope.subarray(38, 54)),
  };
}

/** What an envelope must claim to be accepted in a given request. */
export interface EnvelopeExpectation {
  kind: EnvelopeKind;
  spaceId: string;
  objectId: string;
  deviceId: string;
  /** The space's current epoch. Envelopes may use it or an older one still being flushed. */
  currentEpoch: number;
}

/**
 * Returns why an envelope doesn't match what the request says it is, or `null` if it does.
 * Encrypting with an epoch newer than the server knows, or claiming another device wrote it, are
 * both refused.
 */
export function checkEnvelope(
  envelope: Uint8Array,
  expected: EnvelopeExpectation,
): string | null {
  const header = readEnvelopeHeader(envelope);
  if (!header) return "isn't a version 1 envelope";
  if (header.kind !== expected.kind) return "is the wrong kind";
  if (header.spaceId !== expected.spaceId) return "belongs to another space";
  if (header.objectId !== expected.objectId) return "belongs to another item";
  if (header.authorDeviceId !== expected.deviceId)
    return "claims another device wrote it";
  if (header.epoch > expected.currentEpoch)
    return "uses a key the space doesn't have";
  return null;
}
