import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/** The runner binary's file name next to the server binary, or on `PATH` in the container. */
export const RUNNER_BINARY = "cilica-task-runner";

/** The job protocol this server speaks to the runner. */
export const RUNNER_PROTOCOL = 1;

/** How a job ended, as the runner reports it. */
export interface RunnerOutput {
  outcome: "succeeded" | "failed" | "refused" | "retry";
  /** Why it was refused or should be retried. Never content. */
  code: string | null;
  /** The result sealed for the owner, base64url, when the task ran. */
  envelope: string | null;
  epoch: number | null;
}

/** A new runner identity from `keygen`. `identity` is secret and must be sealed at once. */
export interface GeneratedRunner {
  id: string;
  identity: string;
  encPk: string;
  signPk: string;
  keyId: string;
}

/** What `version` says, or why the binary couldn't be started. */
export type RunnerHealth =
  { ok: true; version: string } | { ok: false; problem: string };

/** Raised when the runner process can't be run or answers with something unreadable. */
export class RunnerUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunnerUnavailable";
  }
}

/**
 * The Rust task runner (`cilica-task-runner`, built from the app repository's `crates/runner`),
 * started as one process per job. The job, with the runner's secret identity, the task key and a
 * job token, goes in on standard input and the outcome comes back as one JSON line on standard
 * output, so no secret is ever in arguments, the environment or a file. The process gets an empty
 * environment (it never sees the master key), its standard error is dropped, and when it exits
 * everything it read goes with it.
 */
export class RunnerBinary {
  constructor(readonly path: string | undefined) {}

  /**
   * Where the binary is: `CILICA_TASK_RUNNER` when set, otherwise next to the server binary (the
   * compiled server and the Docker image), otherwise nowhere and remote tasks stay off.
   */
  static locate(
    configured: string | undefined,
    execPath = process.execPath,
  ): RunnerBinary {
    if (configured) return new RunnerBinary(configured);
    const beside = join(dirname(execPath), RUNNER_BINARY);
    return new RunnerBinary(existsSync(beside) ? beside : undefined);
  }

  /** Whether the binary starts and speaks this server's job protocol. */
  async health(): Promise<RunnerHealth> {
    if (!this.path)
      return {
        ok: false,
        problem:
          "No task runner is installed. Set CILICA_TASK_RUNNER to the cilica-task-runner binary.",
      };
    try {
      const answer = JSON.parse(
        await this.call(["version"], undefined, 10_000),
      ) as { version?: string; protocol?: number };
      if (answer.protocol !== RUNNER_PROTOCOL)
        return {
          ok: false,
          problem: `The task runner speaks job protocol ${answer.protocol}, and this server speaks ${RUNNER_PROTOCOL}. Install a matching runner.`,
        };
      return { ok: true, version: String(answer.version ?? "unknown") };
    } catch (error) {
      return {
        ok: false,
        problem:
          error instanceof Error
            ? error.message
            : "The task runner didn't start.",
      };
    }
  }

  /** A new runner identity. */
  async keygen(): Promise<GeneratedRunner> {
    return JSON.parse(
      await this.call(["keygen"], undefined, 10_000),
    ) as GeneratedRunner;
  }

  /** Runs one job, killing the process after `timeoutMs` or when `signal` aborts. */
  async run(
    job: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<RunnerOutput> {
    const line = await this.call(
      ["run"],
      JSON.stringify(job),
      timeoutMs,
      signal,
    );
    const output = JSON.parse(line) as RunnerOutput;
    if (!["succeeded", "failed", "refused", "retry"].includes(output.outcome))
      throw new RunnerUnavailable(
        "The task runner answered with something this server doesn't understand.",
      );
    return output;
  }

  /** Starts the binary with `args`, writes `input`, and returns the last line it printed. */
  private async call(
    args: string[],
    input: string | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!this.path) throw new RunnerUnavailable("No task runner is installed.");
    let child: ReturnType<typeof Bun.spawn>;
    try {
      child = Bun.spawn([this.path, ...args], {
        stdin: input === undefined ? "ignore" : "pipe",
        stdout: "pipe",
        stderr: "ignore",
        env: {},
      });
    } catch {
      throw new RunnerUnavailable(
        "The task runner couldn't be started. Check CILICA_TASK_RUNNER points at the cilica-task-runner binary.",
      );
    }

    // Hand over the job, and stop the process when it takes too long or the server is stopping
    if (input !== undefined && child.stdin && typeof child.stdin !== "number") {
      child.stdin.write(input);
      await child.stdin.end();
    }
    let timedOut = false;
    const kill = () => child.kill();
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    signal?.addEventListener("abort", kill, { once: true });
    try {
      const stdout = await new Response(child.stdout as ReadableStream).text();
      const code = await child.exited;
      if (timedOut) throw new RunnerUnavailable("timed_out");
      const line = stdout.trim().split("\n").at(-1);
      if (code !== 0 || !line)
        throw new RunnerUnavailable(
          `The task runner stopped with exit code ${code}.`,
        );
      return line;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", kill);
    }
  }
}
