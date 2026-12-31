import * as fs from "node:fs";
import * as path from "node:path";
import {
  ExecDiagnostics,
  type ExecOptions,
  posixShellQuote,
  type SandboxAdapter,
  SandboxExecError,
  type SandboxHandle,
  validateExecInput,
} from "@bunny-agent/manager";
import { Daytona } from "@daytona/sdk";
import {
  ConflictError,
  type CreateSandboxOptions,
  DISABLED,
  FeatureNotEnabledError,
  FileAccessDeniedError,
  NotFoundError,
  type Sandbox,
  type SandboxState,
  SandboxTerminalStateError,
  type VolumeMount,
  type WaitResult,
} from "@daytona/sdk/v2";

type DaytonaClient = Daytona["v2"];

/** Used without a `snapshot`: Daytona's default image has no Node.js to install the runner with. */
const NODE_IMAGE = "node:24";

/** Default time for a sandbox to start, including the wait for free capacity. */
const DEFAULT_TIMEOUT_SECONDS = 300;

/** Extra time for the client, so that Daytona gives up first and says why. */
const TIMEOUT_MARGIN_SECONDS = 10;

/** The longest lifetime and the longest wait for free capacity that Daytona allows. */
const ONE_DAY_SECONDS = 24 * 60 * 60;

/** How long an attach tries again when another one is in its way. */
const RETRY_TIMEOUT_MS = 10_000;

/** The sandbox is on its way up and has not run yet. */
const STARTING_STATES: readonly SandboxState[] = [
  "queued",
  "creating",
  "starting",
];

/** The sandbox can never run again. */
const GONE_STATES: readonly SandboxState[] = [
  "error",
  "destroying",
  "destroyed",
];

/** 409: another client was faster. A failed start is a ConflictError as well. */
function isConflict(error: unknown): boolean {
  return (
    error instanceof ConflictError &&
    !(error instanceof SandboxTerminalStateError)
  );
}

/** Repeat `action` for a while, as long as it fails with an error that `canRetry` accepts. */
async function withRetry<T>(
  canRetry: (error: unknown) => boolean,
  action: () => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + RETRY_TIMEOUT_MS;
  while (true) {
    try {
      return await action();
    } catch (error) {
      if (!canRetry(error) || Date.now() >= deadline) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

/**
 * Options for creating a DaytonaSandbox instance
 */
export interface DaytonaSandboxOptions {
  /** Daytona API key (defaults to DAYTONA_API_KEY env var) */
  apiKey?: string;
  /**
   * Seconds a sandbox may take to start, including the wait for free capacity
   * (default: 300, 0 means as long as Daytona allows: one day).
   * A new sandbox that does not run in time is deleted.
   */
  timeout?: number;
  /** Path to template directory to upload */
  templatesPath?: string;
  /** Volume name for persistence (will be created if not exists) */
  volumeName?: string;
  /** Mount path for the volume (default: /bunny-agent) */
  volumeMountPath?: string;
  /**
   * Auto-stop interval in minutes (0 means disabled).
   * Default is 15 minutes.
   * The sandbox will automatically stop after being idle for this duration.
   * Daytona also ends every sandbox one day after it was last started or attached.
   */
  autoStopInterval?: number;
  /**
   * Auto-delete interval in minutes.
   * - Negative value: disabled, a stopped sandbox is started again on attach
   * - 0: delete instead of stopping (default)
   * - Positive value: delete this many minutes later than it would have stopped.
   *   Daytona has no timer for stopped sandboxes, so it keeps running until then.
   */
  autoDeleteInterval?: number;
  /**
   * Sandbox name for reuse.
   * If provided, will try to get existing sandbox by name first.
   * If not found, creates a new sandbox with this name.
   * If not provided, a new sandbox is always created (without a name).
   */
  name?: string;

  /**
   * Name or ID of the Daytona image to use, called a snapshot on Daytona v0.
   * If provided, uses a custom image with pre-installed dependencies.
   * This skips npm install for claude-agent-sdk and runner-cli.
   * Create it with `make daytona` in docker/bunny-agent-claude. Image names have
   * no "/" or ":", so "vikadata/bunny-agent:0.1.0" stands for the image
   * "vikadata-bunny-agent-0.1.0".
   */
  snapshot?: string;

  /**
   * Environment variables to set in the sandbox.
   * These will be available to all commands executed in the sandbox.
   */
  env?: Record<string, string>;

  /**
   * Working directory for the agent inside the sandbox.
   * Will be created if it doesn't exist.
   *
   * @default '/workspace'
   */
  workdir?: string;
}

/**
 * Daytona-based sandbox implementation, on Daytona v2.
 *
 * This adapter supports sandbox reuse based on sandbox name.
 * When a name is provided, it will attempt to get an existing sandbox
 * by that name first. If not found, creates a new sandbox with that name.
 * If no name is provided, a new sandbox is always created.
 */
export class DaytonaSandbox implements SandboxAdapter {
  private readonly apiKey?: string;
  private readonly timeout: number;
  private readonly templatesPath?: string;
  private readonly volumeName?: string;
  private readonly volumeMountPath: string;
  private readonly autoStopInterval: number;
  private readonly autoDeleteInterval: number;
  private readonly name?: string;
  private readonly snapshot?: string;
  private readonly env: Record<string, string>;
  private readonly workdir: string;

  /** Current handle for the sandbox instance */
  private currentHandle: SandboxHandle | null = null;

  constructor(options: DaytonaSandboxOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.DAYTONA_API_KEY;
    this.timeout =
      (options.timeout ?? DEFAULT_TIMEOUT_SECONDS) || ONE_DAY_SECONDS;
    this.templatesPath = options.templatesPath;
    this.volumeName = options.volumeName;
    this.volumeMountPath = options.volumeMountPath ?? "/bunny-agent";
    // Default auto-stop to 15 minutes
    this.autoStopInterval = options.autoStopInterval ?? 15;
    // Default auto-delete to right away (0)
    this.autoDeleteInterval = options.autoDeleteInterval ?? 0;
    this.name = options.name;
    this.snapshot = options.snapshot;
    this.env = options.env ?? {};
    this.workdir = options.workdir ?? "/workspace";
  }

  /**
   * Get the environment variables configured for this sandbox.
   */
  getEnv(): Record<string, string> {
    return this.env;
  }

  /**
   * Get the working directory configured for this sandbox.
   */
  getWorkdir(): string {
    return this.workdir;
  }

  /**
   * Get the runner command to execute in the sandbox.
   * Snapshot uses image's bunny-agent; otherwise npm-installed runner-cli,
   * which publishes its bin as `bunny-agent-runner`.
   */
  getRunnerCommand(): string[] {
    if (this.snapshot) {
      return ["bunny-agent", "run"];
    }
    return [`${this.workdir}/node_modules/.bin/bunny-agent-runner`, "run"];
  }

  getHandle(): SandboxHandle | null {
    return this.currentHandle;
  }

  async attach(): Promise<SandboxHandle> {
    if (!this.apiKey) {
      throw new Error(
        "Daytona API key not found. Please set DAYTONA_API_KEY environment variable or pass apiKey option.",
      );
    }

    // Return existing handle if already attached
    if (this.currentHandle) {
      return this.currentHandle;
    }

    const client = new Daytona({ apiKey: this.apiKey }).v2;

    // Another attach can create the volume or the sandbox at the same time. The
    // search finds a new sandbox only after about a second, and until then
    // Daytona refuses a create with the same name but other options.
    const { sandbox, isNew } = await withRetry(isConflict, async () => {
      const existing = this.name
        ? await this.findSandbox(client, this.name)
        : undefined;
      return {
        sandbox: existing ?? (await this.createNewSandbox(client)),
        isNew: !existing,
      };
    });
    console.log(`[Daytona] Sandbox ${sandbox.id} ready`);

    const handle = new DaytonaHandle(
      sandbox,
      sandbox.id,
      this.env,
      this.workdir,
    );

    try {
      await this.prepareWorkdir(handle);

      // Files are kept with the sandbox, so existing ones don't need re-initialization
      if (isNew) {
        await this.initializeSandbox(handle);
      } else if (this.snapshot) {
        // For existing sandbox with snapshot, copy template files from /opt/bunny-agent/templates
        console.log(
          `[Daytona] Copying template files from snapshot for existing sandbox`,
        );
        await handle.runCommand(
          `if [ -d "/opt/bunny-agent/templates" ]; then ` +
            `cp -r /opt/bunny-agent/templates/. ${this.workdir}/ 2>/dev/null && ` +
            `echo "Template files copied"; ` +
            `fi`,
        );
      }

      // Upload template files if templatesPath is provided (overrides snapshot templates)
      await this.uploadTemplates(handle);
    } catch (error) {
      // The next attach would find a half-initialized sandbox by its name
      if (isNew) {
        await this.discardSandbox(client, sandbox.id);
      }
      throw error;
    }

    // Store the handle
    this.currentHandle = handle;

    return handle;
  }

  /**
   * Find the sandbox with this name and make sure that it runs.
   * Returns undefined if there is none, or none that can run again.
   */
  private async findSandbox(
    client: DaytonaClient,
    name: string,
  ): Promise<Sandbox | undefined> {
    console.log(`[Daytona] Looking for existing sandbox with name: ${name}`);
    const [sandbox] = await client.findByName(name);
    if (!sandbox) {
      return undefined;
    }

    try {
      // The search can be a few seconds behind
      await sandbox.refreshData();
    } catch (error) {
      if (error instanceof NotFoundError) {
        return undefined;
      }
      throw error;
    }
    console.log(
      `[Daytona] Found existing sandbox: ${sandbox.id}, state: ${sandbox.state}`,
    );

    if (GONE_STATES.includes(sandbox.state)) {
      // Until it is deleted, a create with the same name returns this sandbox
      await sandbox.delete();
      return undefined;
    }
    await this.ensureStarted(sandbox);
    return sandbox;
  }

  /**
   * Start an existing sandbox, or wait for a start that is already on its way.
   */
  private async ensureStarted(sandbox: Sandbox): Promise<void> {
    const timeoutSeconds = this.timeout + TIMEOUT_MARGIN_SECONDS;

    if (sandbox.state === "started") {
      // Commands reset only the idle timeout, so start the lifetime over as well
      await sandbox.updateLifecyclePolicy({ timeoutSeconds: ONE_DAY_SECONDS });
      await sandbox.resetIdleTimer();
      return;
    }

    if (sandbox.state === "stopping" || sandbox.state === "pausing") {
      await sandbox.wait({
        until: ["started", "stopped", "paused"],
        timeoutSeconds,
      });
    }

    // A sandbox that waits for free capacity can still read "stopped".
    // Daytona refuses a second start then.
    if (!sandbox.startPending && !STARTING_STATES.includes(sandbox.state)) {
      console.log(`[Daytona] Starting ${sandbox.state} sandbox: ${sandbox.id}`);
      const options = { timeoutSeconds, queueTimeoutSeconds: this.timeout };
      try {
        await (sandbox.state === "paused"
          ? sandbox.resume(options)
          : sandbox.start(options));
        return;
      } catch (error) {
        if (!isConflict(error)) {
          throw error;
        }
      }
    }

    console.log(`[Daytona] Waiting for sandbox to start: ${sandbox.id}`);
    await sandbox.wait({ until: "started", timeoutSeconds });
  }

  /**
   * Create a new sandbox with the configured settings
   */
  private async createNewSandbox(client: DaytonaClient): Promise<Sandbox> {
    const image = this.snapshot
      ? this.snapshot.replace(/[^\w.-]/g, "-")
      : (await client.images.pull(NODE_IMAGE, { timeoutSeconds: this.timeout }))
          .id;
    console.log(
      `[Daytona] Creating new sandbox${this.name ? ` with name "${this.name}"` : ""}, image="${this.snapshot ? image : NODE_IMAGE}", autoStopInterval=${this.autoStopInterval}min, autoDeleteInterval=${this.autoDeleteInterval}min`,
    );

    const sandbox = await client
      .create(image, {
        name: this.name,
        env: this.env,
        volumes: await this.getVolumeMounts(client),
        ...this.getLifecycle(),
        // Without a limit, Daytona keeps a create waiting for free capacity for a day
        createTimeoutSeconds: this.timeout,
        waitSeconds: this.timeout + TIMEOUT_MARGIN_SECONDS,
      })
      .catch(async (error) => {
        if (error instanceof SandboxTerminalStateError) {
          await this.discardSandbox(client, error.sandboxId);
        }
        throw error;
      });

    // create() also returns a sandbox that is still waiting when the time is up
    if (sandbox.state !== "started") {
      if (STARTING_STATES.includes(sandbox.state)) {
        await this.discardSandbox(client, sandbox.id);
      }
      throw new Error(
        `Daytona sandbox ${sandbox.id} did not start within ${this.timeout}s (state: ${sandbox.state})`,
      );
    }

    console.log(`[Daytona] Sandbox ${sandbox.id} created and started`);
    return sandbox;
  }

  /**
   * Delete a new sandbox that is of no use. Left alone, it could still start
   * later and cost money, or be returned by the next create with its name.
   */
  private async discardSandbox(
    client: DaytonaClient,
    sandboxId: string,
  ): Promise<void> {
    await client.delete(sandboxId).catch((error) => {
      console.warn(
        `[Daytona] Could not delete sandbox ${sandboxId}: ${error.message}`,
      );
    });
  }

  /**
   * Get or create the volume if volumeName is provided
   */
  private async getVolumeMounts(
    client: DaytonaClient,
  ): Promise<VolumeMount[] | undefined> {
    const name = this.volumeName;
    if (!name) {
      return undefined;
    }
    console.log(`[Daytona] Getting/creating volume: ${name}`);
    const volume = await client.volumes
      .get(name, { create: true })
      .catch((error) => {
        // Not every organization can create disk volumes, the default type
        if (error instanceof FeatureNotEnabledError) {
          return client.volumes.create({ name, type: "bucket" });
        }
        throw error;
      });
    console.log(
      `[Daytona] Using ${volume.type} volume ${volume.id} at ${this.volumeMountPath}`,
    );
    return [{ volumeId: volume.id, mountPath: this.volumeMountPath }];
  }

  /**
   * Translate the auto-stop and auto-delete intervals. A Daytona v2 sandbox has
   * an idle timeout and a lifetime instead, each with one action. The lifetime
   * cannot be turned off, and is only 5 minutes unless it is set.
   */
  private getLifecycle(): Pick<
    CreateSandboxOptions,
    "persistent" | "lifecyclePolicy"
  > {
    const persistent = this.autoDeleteInterval !== 0;
    const idleMinutes =
      this.autoStopInterval + Math.max(this.autoDeleteInterval, 0);
    return {
      persistent,
      lifecyclePolicy: {
        timeoutSeconds: ONE_DAY_SECONDS,
        onTimeout: persistent ? "stop" : "delete",
        ...(this.autoStopInterval > 0
          ? {
              idleExpirySeconds: idleMinutes * 60,
              onIdleTimeout: this.autoDeleteInterval < 0 ? "stop" : "delete",
            }
          : { idleExpirySeconds: DISABLED }),
      },
    };
  }

  /**
   * Create the workdir and make sure that the image's user can write to it and
   * to the volume. A disk volume belongs to root after every create and start.
   */
  private async prepareWorkdir(handle: DaytonaHandle): Promise<void> {
    const workdir = posixShellQuote(this.workdir);
    const volume = this.volumeName && posixShellQuote(this.volumeMountPath);

    const check = await handle.runCommand(
      `mkdir -p ${workdir} 2>/dev/null; ` +
        `[ -w ${workdir} ] ${volume ? `&& [ -w ${volume} ] ` : ""}|| { id -u; exit 1; }`,
    );
    if (check.exitCode === 0) {
      return;
    }

    const user = check.stdout.trim();
    console.log(`[Daytona] Giving ${this.workdir} to user ${user}`);
    const result = await handle.runCommand(
      `mkdir -p ${workdir} && chown ${user} ${workdir}` +
        (volume ? ` && chown -R ${user} ${volume}` : ""),
      { user: "root" },
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `Failed to prepare ${this.workdir}: ${result.stderr || result.stdout}`,
      );
    }
  }

  private async initializeSandbox(handle: DaytonaHandle): Promise<void> {
    // If using custom snapshot with pre-installed dependencies - no npm install needed
    if (this.snapshot) {
      console.log(
        `[Daytona] Using custom snapshot "${this.snapshot}", dependencies are in /opt/bunny-agent`,
      );
      // Copy template files from /opt/bunny-agent/templates to workspace (if exists in snapshot)
      // Use "." to include hidden files like .claude
      const copyTemplateResult = await handle.runCommand(
        `if [ -d "/opt/bunny-agent/templates" ]; then ` +
          `cp -r /opt/bunny-agent/templates/. ${this.workdir}/ 2>/dev/null && ` +
          `echo "Template files copied from snapshot"; ` +
          `fi`,
      );
      if (copyTemplateResult.stdout) {
        console.log(`[Daytona] ${copyTemplateResult.stdout.trim()}`);
      }
    }

    // Setup runner (runner-cli brings in @anthropic-ai/claude-agent-sdk as dependency)
    if (this.snapshot) {
      console.log(`[Daytona] Using pre-installed runner-cli from snapshot`);
    } else {
      // Install runner-cli from npm (includes claude-agent-sdk)
      console.log(
        `[Daytona] Installing @bunny-agent/runner-cli@latest to ${this.workdir}`,
      );

      const installResult = await handle.runCommand(
        `cd ${this.workdir} && npm install --no-audit --no-fund --prefer-offline @bunny-agent/runner-cli@latest 2>&1`,
        { timeoutSec: 10 * 60 },
      );
      if (installResult.exitCode !== 0) {
        console.error(
          `[Daytona] Failed to install runner-cli (exit ${installResult.exitCode}): ${installResult.stdout}`,
        );
        throw new Error(
          `Failed to install @bunny-agent/runner-cli: ${installResult.stdout}`,
        );
      }
      console.log(
        `[Daytona] Successfully installed @bunny-agent/runner-cli to ${this.workdir}`,
      );
    }
  }

  /**
   * Upload the templates to the workdir (where runner will execute). A bucket
   * volume refuses to write a file that is open elsewhere, for example while
   * another attach uploads the same templates, so try again for a while.
   */
  private async uploadTemplates(handle: DaytonaHandle): Promise<void> {
    if (!this.templatesPath) {
      return;
    }
    if (!fs.existsSync(this.templatesPath)) {
      console.warn(
        `[Daytona] Template path specified but not found: ${this.templatesPath}`,
      );
      return;
    }

    const templateFiles = this.collectFiles(this.templatesPath, "");
    console.log(
      `[Daytona] Uploading ${templateFiles.length} template files to ${this.workdir}`,
    );
    await withRetry(
      (error) => error instanceof FileAccessDeniedError,
      () => handle.upload(templateFiles, this.workdir),
    );
  }

  private collectFiles(
    dir: string,
    prefix: string,
  ): Array<{ path: string; content: Uint8Array | string }> {
    const files: Array<{ path: string; content: Uint8Array | string }> = [];
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") {
          continue;
        }
        files.push(...this.collectFiles(fullPath, relativePath));
      } else if (entry.isFile()) {
        files.push({
          path: relativePath,
          content: fs.readFileSync(fullPath),
        });
      }
    }

    return files;
  }
}

/**
 * Handle for an active Daytona sandbox
 */
class DaytonaHandle implements SandboxHandle {
  private readonly sandbox: Sandbox;
  private readonly _sandboxId: string;
  private readonly sandboxEnv: Record<string, string>;
  private readonly workdir: string;

  constructor(
    sandbox: Sandbox,
    sandboxId: string,
    sandboxEnv: Record<string, string> = {},
    workdir = "/workspace",
  ) {
    this.sandbox = sandbox;
    this._sandboxId = sandboxId;
    this.sandboxEnv = sandboxEnv;
    this.workdir = workdir;
  }

  /**
   * Get the sandbox instance ID.
   */
  getSandboxId(): string {
    return this._sandboxId;
  }

  /**
   * Daytona does not expose volumes on the handle.
   */
  getVolumes(): null {
    return null;
  }

  /**
   * Get the working directory for this sandbox handle
   */
  getWorkdir(): string {
    return this.workdir;
  }

  /**
   * Escape a string for safe use in shell commands
   * Uses single quotes and escapes any single quotes within the string
   */
  private shellEscape(arg: string): string {
    // If the argument contains no special characters, return as-is
    if (/^[a-zA-Z0-9._\-/=]+$/.test(arg)) {
      return arg;
    }
    return posixShellQuote(arg);
  }

  /**
   * Build a shell-safe command string from an array of arguments
   */
  private buildShellCommand(command: string[]): string {
    return command.map((arg) => this.shellEscape(arg)).join(" ");
  }

  /**
   * Run a command and wait for completion (used internally)
   * @param cmd - Command to execute
   * @param options.timeoutSec - Timeout in seconds (default: 300 = 5 minutes)
   * @param options.user - User that runs the command (default: the image's user)
   */
  async runCommand(
    cmd: string,
    { timeoutSec = 300, user }: { timeoutSec?: number; user?: string } = {},
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    console.log(`[Daytona] runCommand: ${cmd}`);
    const result = await this.sandbox.exec(cmd, {
      executionTimeoutSeconds: timeoutSec,
      user,
    });
    console.log(
      `[Daytona] runCommand completed: exit=${result.exitCode}, reason=${result.reason}`,
    );
    return {
      // There is no exit code after a timeout
      exitCode: result.exitCode ?? -1,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }

  exec(command: string[], opts?: ExecOptions): AsyncIterable<Uint8Array> {
    // Merge sandbox-level env with call-level env (call-level takes precedence)
    // Add NODE_PATH so Node can find packages installed in workspace
    // Add PATH so shell can find bunny-agent command
    // Add IS_SANDBOX because Claude Code refuses to skip permissions as root,
    // the default user, without it
    const envWithNodePath: Record<string, string> = {
      NODE_PATH: `${this.workdir}/node_modules`,
      PATH: `${this.workdir}/node_modules/.bin:/usr/local/bin:/usr/bin:/bin`,
      IS_SANDBOX: "1",
      ...this.sandboxEnv,
      ...opts?.env,
    };
    validateExecInput(command, envWithNodePath);

    // Debug: log environment variables being passed to sandbox
    console.log(
      "[Daytona] Environment variables:",
      Object.keys(envWithNodePath),
    );
    console.log(
      "[Daytona] ANTHROPIC_API_KEY present:",
      !!envWithNodePath.ANTHROPIC_API_KEY,
    );

    return this.streamCommand(
      this.buildShellCommand(command),
      envWithNodePath,
      opts,
    );
  }

  private async *streamCommand(
    shellCommand: string,
    env: Record<string, string>,
    opts?: ExecOptions,
  ): AsyncGenerator<Uint8Array> {
    const signal = opts?.signal;
    if (signal?.aborted) {
      return;
    }
    // Redact the caller's values only: IS_SANDBOX would redact every "1"
    const diagnostics = new ExecDiagnostics({
      ...this.sandboxEnv,
      ...opts?.env,
    });
    const encoder = new TextEncoder();
    let result: WaitResult | undefined;
    let stopCommand: (() => Promise<void>) | undefined;

    try {
      const command = await this.sandbox.process.start(shellCommand, {
        cwd: opts?.cwd ?? this.workdir,
        env,
        executionTimeoutSeconds: (opts?.timeout ?? 0) / 1000,
      });
      console.log("[Daytona] Command started, id:", command.id);

      let stopped: Promise<void> | undefined;
      stopCommand = () => {
        stopped ??= command
          .kill({ signal: "TERM", escalateAfterSeconds: 5 })
          .catch(() => console.error("[Daytona] Failed to stop command"));
        return stopped;
      };
      // Listen on the signal as well: the caller may not be reading when it
      // aborts, or may have stopped reading before
      signal?.addEventListener("abort", stopCommand, { once: true });

      for await (const event of command.streamLogs({ signal })) {
        if (event.type === "log" && event.frame.channel === "stdout") {
          yield encoder.encode(event.frame.data);
        } else if (event.type === "log" && event.frame.channel === "stderr") {
          diagnostics.append(event.frame.data);
        } else if (event.type === "warning") {
          console.warn(`[Daytona] Output was lost: ${event.message}`);
        } else if (event.type === "state") {
          // The command has ended. Do not wait for background processes that
          // it left behind and that keep its output open.
          result = event.result;
          break;
        }
      }
      result ??= await command.wait({ signal });
      signal?.removeEventListener("abort", stopCommand);
    } catch (err) {
      await stopCommand?.();
      if (signal?.aborted) {
        console.log("[Daytona] Command execution aborted by user");
        return;
      }
      const error = diagnostics.failure(err);
      console.error("[Daytona] Command execution error:", error.message);
      throw error;
    }

    console.log("[Daytona] Command completed, exitCode:", result.exitCode);
    if (result.exitCode !== 0) {
      throw new SandboxExecError(
        result.exitCode === undefined
          ? `Command ended without an exit code (${result.reason})`
          : `Command exited with code ${result.exitCode}`,
        {
          code: result.reason === "timed_out" ? "timeout" : "nonzero_exit",
          exitCode: result.exitCode,
          signal: result.signal,
          stderr: diagnostics.text(),
        },
      );
    }
  }

  async upload(
    files: Array<{ path: string; content: Uint8Array | string }>,
    targetDir: string,
  ): Promise<void> {
    if (files.length === 0) {
      return;
    }
    const { errors } = await this.sandbox.fs.writeMany(
      Object.fromEntries(
        files.map((file) => [
          this.resolvePath(targetDir, file.path),
          typeof file.content === "string"
            ? new TextEncoder().encode(file.content)
            : file.content,
        ]),
      ),
    );
    if (errors.length > 0) {
      throw new Error(`Failed to upload to ${targetDir}: ${errors.join("; ")}`);
    }
  }

  async readFile(filePath: string): Promise<string> {
    const bytes = await this.sandbox.fs.readBytes(this.resolvePath(filePath));
    return new TextDecoder().decode(bytes);
  }

  /** Daytona takes only absolute paths; others are relative to the workdir. */
  private resolvePath(...paths: string[]): string {
    return path.posix.resolve(this.workdir, ...paths);
  }

  async destroy(): Promise<void> {
    // Daytona sandbox lifecycle is managed by the platform, no manual cleanup needed
    // The sandbox will stop or be deleted based on the configured intervals
  }
}
