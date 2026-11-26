import { afterAll, expect, test } from "bun:test";
import { SYSTEM } from "../src/audit/audit-log.ts";
import { linkSessionMessage, ROLE } from "../src/crypto/signatures.ts";
import { body, createTestServer, uniqueEmail } from "./harness.ts";
import { readyAccount } from "./support/accounts.ts";
import {
  b64,
  grant,
  linkCertificate,
  random,
  signingKey,
} from "./support/client-keys.ts";

// Capture everything the server writes, at the most verbose level
const lines: string[] = [];
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
  lines.push(
    typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
  );
  return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
}) as typeof process.stdout.write;

const server = await createTestServer({ CILICA_LOG_LEVEL: "debug" });
const { services, request } = server;
afterAll(async () => {
  process.stdout.write = write;
  await services.close();
});

test("link secrets, report details, sealed keys and invitees' emails never reach a log line", async () => {
  const marker = "MARKERLINKSECRET0123456789abcdefghijklmnopq";
  expect(marker).toHaveLength(43);
  const invitee = uniqueEmail("markerinvitee");
  const sealed = random(72);

  // Share, invite someone without an account, and turn a link on
  const owner = await readyAccount(server);
  const spaceId = Bun.randomUUIDv7();
  const ownerGrant = await grant(
    owner.deviceKey,
    owner.deviceId,
    spaceId,
    0,
    owner.userId,
  );
  await owner.api("/shares", {
    method: "POST",
    json: {
      spaceId,
      grant: { wrapped: ownerGrant.wrapped, signature: ownerGrant.signature },
    },
  });
  await services.settings.set("signup.policy", "open", SYSTEM);
  await owner.api(`/shares/${spaceId}/people`, {
    method: "POST",
    json: { email: invitee, role: ROLE.viewer, invite: true },
  });

  // Look for people by that email, as typing in the share dialog does
  await owner.api(`/shares/people?q=${encodeURIComponent(invitee)}`);
  const linkKey = await signingKey();
  const linkId = Bun.randomUUIDv7();
  const certificate = await linkCertificate(
    owner.deviceKey,
    owner.deviceId,
    spaceId,
    linkId,
    ROLE.editor,
    linkKey.publicKey,
  );
  await owner.api(`/shares/${spaceId}/link`, {
    method: "POST",
    json: {
      id: linkId,
      role: ROLE.editor,
      certificate: b64(certificate),
      wrap: b64(sealed),
      sealedSecret: b64(sealed),
      epoch: 0,
    },
  });

  // Open it, then report it with its key and a description
  const { challenge } = await body(
    await request(`/api/v1/links/${linkId}/challenge`, { method: "POST" }),
  );
  const signature = await linkKey.sign(
    linkSessionMessage(
      linkId,
      new Uint8Array(Buffer.from(challenge, "base64url")),
    ),
  );
  const session = await body(
    await request(`/api/v1/links/${linkId}/session`, {
      method: "POST",
      json: { challenge, signature: b64(signature) },
    }),
  );
  await request(`/api/v1/links/${linkId}/report`, {
    method: "POST",
    json: { reason: "other", details: "MARKERDETAILS-0001", secret: marker },
  });
  // A request with a broken session token is refused and logged without the token
  await request("/api/v1/sync/spaces/" + spaceId + "/changes", {
    headers: { authorization: `Bearer ${session.token}x` },
  });

  const output = lines.join("\n");
  for (const value of [
    marker,
    "MARKERDETAILS-0001",
    invitee,
    b64(sealed),
    session.token,
  ])
    expect(output).not.toContain(value);
});
