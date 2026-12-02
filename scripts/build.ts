/**
 * Builds the single `cilica-server` binary (`bun run build`) into `dist/cilica-server`.
 *
 * The binary carries the server, its migrations, the account pages and the dashboard. It doesn't
 * carry the web editor: a server downloads that from the Cilica app's GitHub releases when an
 * admin turns it on, and keeps it up to date (`src/web-editor/updates.ts`). To serve a local build
 * instead, set `CILICA_WEB_EDITOR_DIR` to its folder when the server runs.
 */
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

// The web editor used to be embedded at build time; say where that moved
if (process.env.CILICA_WEB_EDITOR_BUILD) {
  console.warn(
    "CILICA_WEB_EDITOR_BUILD is no longer used: the binary doesn't embed the web editor. To serve a local build, set CILICA_WEB_EDITOR_DIR to its folder when you run the server.",
  );
}

// Compile
const built = Bun.spawnSync(
  [
    "bun",
    "build",
    join(ROOT, "src/main.ts"),
    "--compile",
    "--production",
    "--outfile",
    join(ROOT, "dist/cilica-server"),
  ],
  { cwd: ROOT, stdout: "inherit", stderr: "inherit" },
);
process.exit(built.exitCode ?? 1);
