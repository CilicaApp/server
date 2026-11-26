import { afterAll, expect, test } from "bun:test";
import { auditEvent, passkey } from "../src/db/schema/index.ts";
import { body, createTestServer } from "./harness.ts";
import { readyAccount } from "./support/accounts.ts";
import { b64, passkeyCertificate, random } from "./support/client-keys.ts";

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
const { services } = server;
afterAll(async () => {
  process.stdout.write = write;
  server.app.pages.stop();
  await services.close();
});

test("passkey wraps and relayed keys never reach a log line or the audit log", async () => {
  const me = await readyAccount(server);
  const wrap = b64(random(180));
  const sealed = b64(random(172));

  // A passkey that unlocks, used once
  const id = Bun.randomUUIDv7();
  const credentialId = b64(random(20));
  await services.db.primary.insert(passkey).values({
    id,
    userId: me.userId,
    publicKey: b64(random(77)),
    credentialID: credentialId,
    counter: 0,
    deviceType: "multiDevice",
    backedUp: true,
  });
  const certificate = await passkeyCertificate(
    me.accountKey,
    me.userId,
    credentialId,
    random(32),
  );
  await me.api(`/keys/passkeys/${id}`, {
    method: "PUT",
    json: { certificate: b64(certificate), wrap },
  });
  await me.api(`/keys/passkeys/wrap?${new URLSearchParams({ credentialId })}`);

  // A relay filled and read
  const relay = await body(
    await me.api("/keys/relays", { method: "POST", json: {} }),
  );
  await me.api(`/keys/relays/${relay.id}`, {
    method: "PUT",
    json: { sealed },
  });
  await me.api(`/keys/relays/${relay.id}`);

  // Neither the logs nor the audit entries hold the sealed bytes
  const audit = JSON.stringify(
    await services.db.primary.select().from(auditEvent),
  );
  for (const secret of [wrap, sealed]) {
    expect(lines.join("")).not.toContain(secret);
    expect(audit).not.toContain(secret);
  }
});
