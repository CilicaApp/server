import { defineConfig } from "drizzle-kit";

/** drizzle-kit settings for generating SQL migrations from the schema. */
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema/index.ts",
  out: "./drizzle",
  casing: "snake_case",
  dbCredentials: {
    url: process.env.DATABASE_URL ?? "postgres://localhost/cilica",
  },
});
