import { describe, expect, test } from "bun:test";
import { Config, ConfigError } from "../src/config.ts";

/** Loads a configuration from the minimum a server needs plus `env`. */
function load(env: Record<string, string>) {
  return Config.load({
    NODE_ENV: "test",
    CILICA_PUBLIC_URL: "https://notes.example.com",
    CILICA_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
    DATABASE_URL: "postgres://localhost/cilica_test",
    ...env,
  });
}

describe("cross-field rules", () => {
  test("the dashboard address must be on the public host for passkeys", () => {
    expect(() =>
      load({
        CILICA_ADMIN_PORT: "9091",
        CILICA_ADMIN_URL: "https://admin.elsewhere.com",
      }),
    ).toThrow(ConfigError);
    expect(
      load({
        CILICA_ADMIN_PORT: "9091",
        CILICA_ADMIN_URL: "https://admin.notes.example.com",
      }).adminOrigin?.hostname,
    ).toBe("admin.notes.example.com");
  });

  test("a tasks node without the api role needs the runner API address", () => {
    expect(() => load({ CILICA_ROLES: "tasks" })).toThrow(ConfigError);
    expect(
      load({
        CILICA_ROLES: "tasks",
        CILICA_RUNNER_API_URL: "http://api.internal:8080",
      }).runnerApiUrl,
    ).toBe("http://api.internal:8080");
    expect(load({ CILICA_ROLES: "api,tasks" }).has("tasks")).toBeTrue();
  });
});
