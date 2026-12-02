/**
 * `bun fmt` in this repository (the `fmt` script in package.json takes it over). Formats only the
 * files you name, so it never rewrites someone else's work in progress or files that were
 * committed as they are. A bare `bun fmt` is refused; `bun fmt --check` still checks everything.
 */

// ---------- Guard ---------- //

/** Decides whether a `bun fmt` call is allowed, and runs Bun's formatter if it is. */
class FormatGuard {
  /** @param args The arguments given to `bun fmt`. */
  constructor(private readonly args: string[]) {}

  /** Whether the call names at least one file, directory or pattern, or only what's staged. */
  get namesFiles(): boolean {
    return this.args.some((arg) => !arg.startsWith("-") || arg === "--staged");
  }

  /**
   * Whether the call formats every file that differs from a branch, which in a shared checkout
   * includes other people's uncommitted work.
   */
  get sweepsChanges(): boolean {
    return this.args.some(
      (arg) => arg === "--changed" || arg.startsWith("--changed="),
    );
  }

  /** Whether the call only reads (checks) and writes nothing. */
  get onlyChecks(): boolean {
    return this.args.some((arg) => arg === "--check" || arg === "-c");
  }

  /** Runs Bun's own formatter with the same arguments, or explains why it won't. */
  async run(): Promise<number> {
    // A call that would rewrite the whole repository is refused
    if (!this.onlyChecks && (this.sweepsChanges || !this.namesFiles)) {
      console.error(
        [
          "bun fmt needs the files you changed, so it doesn't reformat everyone else's.",
          "",
          "  bun fmt src/admin/client/pages/settings.tsx docs/admin-and-management.md",
          "",
          "To see which files need formatting without changing them: bun fmt --check",
        ].join("\n"),
      );
      return 1;
    }

    // Otherwise hand over to Bun's formatter, skipping this script
    const formatter = Bun.spawn(
      [process.execPath, "fmt", "--no-script", ...this.args],
      { stdio: ["inherit", "inherit", "inherit"] },
    );
    return await formatter.exited;
  }
}

process.exit(await new FormatGuard(process.argv.slice(2)).run());
