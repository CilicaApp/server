import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { MIGRATION_FILES } from "../src/db/migrations.gen.ts";

test("every migration is embedded (run `bun run db:generate` after changing the schema)", async () => {
  const onDisk = (await readdir(new URL("../drizzle/", import.meta.url)))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  expect(
    Object.keys(MIGRATION_FILES)
      .filter((name) => name.endsWith(".sql"))
      .sort(),
  ).toEqual(onDisk);
});
