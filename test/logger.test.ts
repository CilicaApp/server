import { expect, test } from "bun:test";
import { Logger } from "../src/logger.ts";

test("secrets, content and plain emails never reach a log line", () => {
  const lines: string[] = [];
  const logger = new Logger({
    sink: (line) => lines.push(line),
    fingerprintKey: new Uint8Array(32).fill(3),
  });

  // Marker strings sent through every kind of sensitive field
  logger.info("marker test", {
    password: "MARKER-1",
    apiKey: "MARKER-2",
    headers: { authorization: "Bearer MARKER-3", cookie: "MARKER-4" },
    nested: [{ token: "MARKER-5" }],
    email: "marker6@example.com",
    body: "MARKER-7",
    bytes: new Uint8Array([1, 2, 3]),
    recoveryWrap: "MARKER-8",
    wrapped: "MARKER-9",
    sealedKeys: "MARKER-10",
    to: "marker11@example.com",
    recipients: ["marker12@example.com"],
    url: "https://example.com/path",
  });

  const output = lines.join("\n");
  for (const marker of [
    "MARKER-1",
    "MARKER-2",
    "MARKER-3",
    "MARKER-4",
    "MARKER-5",
    "marker6@example.com",
    "MARKER-7",
    "MARKER-8",
    "MARKER-9",
    "MARKER-10",
    "marker11@example.com",
    "marker12@example.com",
  ]) {
    expect(output).not.toContain(marker);
  }
  expect(output).toContain("email:");
  expect(output).toContain("https://example.com/path");
});

test("levels below the threshold are dropped", () => {
  const lines: string[] = [];
  const logger = new Logger({
    level: "warn",
    sink: (line) => lines.push(line),
  });
  logger.info("quiet");
  logger.warn("loud");
  expect(lines).toHaveLength(1);
});
