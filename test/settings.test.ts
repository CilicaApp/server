import { afterAll, describe, expect, test } from "bun:test";
import { SYSTEM } from "../src/audit/audit-log.ts";
import { SettingError, Settings } from "../src/settings/settings.ts";
import { createTestServer } from "./harness.ts";

const { services } = await createTestServer();
afterAll(() => services.close());

describe("Settings", () => {
  test("stores secrets sealed and never shows their value", async () => {
    await services.settings.set("email.apiKey", "re_MARKER_KEY", SYSTEM);
    expect(await services.settings.get("email.apiKey")).toBe("re_MARKER_KEY");

    // Sealed at rest
    const [row] = await services.db
      .sql`SELECT value, sealed FROM server_setting WHERE key = 'email.apiKey'`;
    expect(row.value).toBeNull();
    expect(row.sealed).not.toContain("MARKER");

    // Reduced to "is set" in the admin view
    const view = (await services.settings.list()).find(
      (setting) => setting.key === "email.apiKey",
    );
    expect(view?.value).toBeTrue();
  });

  test("validates values", async () => {
    expect(
      services.settings.set("signup.policy", "everyone", SYSTEM),
    ).rejects.toBeInstanceOf(SettingError);
  });

  test("environment variables lock a setting", async () => {
    const locked = new Settings(services.db, services.box, services.audit, {
      CILICA_SERVER_NAME: "Acme notes",
    });
    expect(await locked.get("server.name")).toBe("Acme notes");
    expect(locked.set("server.name", "Other", SYSTEM)).rejects.toThrow(
      "CILICA_SERVER_NAME",
    );
    const view = (await locked.list()).find(
      (setting) => setting.key === "server.name",
    );
    expect(view?.lockedBy).toBe("CILICA_SERVER_NAME");
  });

  test("every change is audited, and the audit log can't be rewritten", async () => {
    await services.settings.set("server.name", "Audited", SYSTEM);
    const [entry] = await services.audit.list({
      targetType: "setting",
      targetId: "server.name",
    });
    expect(entry?.action).toBe("setting.update");
    expect(services.db.sql`DELETE FROM audit_event`).rejects.toThrow(
      "append-only",
    );
  });
});
