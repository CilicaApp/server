/**
 * The web editor's build embedded in a compiled binary. `scripts/build.ts` generates the binary's
 * entry, which imports every file of the build with `{ type: "file" }` (so `bun build --compile`
 * embeds it) and registers them here before the server starts. In development, and in a binary
 * built without the web editor, nothing is registered.
 */

/** Embedded file paths, by their path inside the build (`index.html`, `assets/index-3f9a.js`). */
const files = new Map<string, string>();

/** The app release the embedded build came from, or `null` for a local build. */
let embeddedVersion: string | null = null;

/** Registers the embedded build. Called once by the generated entry. */
export function embedWebEditor(
  entries: Record<string, string>,
  version: string | null = null,
): void {
  for (const [path, file] of Object.entries(entries)) files.set(path, file);
  embeddedVersion = version;
}

/** The embedded build, empty when there is none. */
export function embeddedWebEditor(): ReadonlyMap<string, string> {
  return files;
}

/** The app release the embedded build came from, or `null` (a local build, or none). */
export function embeddedWebEditorVersion(): string | null {
  return embeddedVersion;
}
