import { afterAll, expect, test } from "bun:test";
import { SYSTEM } from "../src/audit/audit-log.ts";
import { linkSessionMessage, ROLE } from "../src/crypto/signatures.ts";
import { body, createTestServer, uniqueEmail } from "./harness.ts";
import { readyAccount } from "./support/accounts.ts";
import {
  b64,
  linkCertificate,
  memberStatement,
  random,
  signingKey,
} from "./support/client-keys.ts";
import { addPerson, share } from "./support/sharing.ts";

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

test("sealed keys, link session tokens and invitees' emails never reach a log line", async () => {
  const invitee = uniqueEmail("markerinvitee");
  const sealed = random(72);

  // Share, invite someone without an account, and turn a link on
  const owner = await readyAccount(server);
  const spaceId = await share(owner);
  await services.settings.set("signup.policy", "open", SYSTEM);
  await addPerson(owner, spaceId, {
    email: invitee,
    role: ROLE.viewer,
    invite: true,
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

  // Open it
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
  // A request with a broken session token is refused and logged without the token
  await request("/api/v1/sync/spaces/" + spaceId + "/changes", {
    headers: { authorization: `Bearer ${session.token}x` },
  });

  const output = lines.join("\n");
  for (const value of [invitee, b64(sealed), session.token])
    expect(output).not.toContain(value);
});

test("the owner's statements that they added someone never reach a log line or the audit log", async () => {
  const owner = await readyAccount(server);
  const spaceId = await share(owner);
  const person = await readyAccount(server);
  const statement = (role: number) =>
    memberStatement(
      owner.deviceKey,
      owner.deviceId,
      spaceId,
      person.email,
      role,
    );

  // Add someone, change their role while they wait, read what's owed, and send a bad one
  const added = await statement(ROLE.viewer);
  await owner.api(`/shares/${spaceId}/people`, {
    method: "POST",
    json: { email: person.email, role: ROLE.viewer, added },
  });
  const changed = await statement(ROLE.editor);
  await owner.api(`/shares/${spaceId}/people/${person.userId}`, {
    method: "PUT",
    json: { userId: person.userId, role: ROLE.editor, added: changed },
  });
  await owner.api("/shares/pending");
  const forged = { ...changed, signature: b64(random(64)) };
  await owner.api(`/shares/${spaceId}/people`, {
    method: "POST",
    json: { email: uniqueEmail(), role: ROLE.viewer, added: forged },
  });

  const signatures = [added, changed, forged].map((row) => row.signature);
  const output = lines.join("\n");
  for (const signature of signatures) expect(output).not.toContain(signature);
  const audit = JSON.stringify(
    await services.db
      .sql`select * from audit_event where target_id = ${spaceId}`,
  );
  expect(audit).toContain("share.role");
  for (const signature of signatures) {
    expect(audit).not.toContain(signature);
    expect(audit).not.toContain(
      Buffer.from(signature, "base64url").toString("hex"),
    );
  }
});
