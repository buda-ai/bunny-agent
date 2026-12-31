import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import type { SandboxExecError as SandboxExecErrorType } from "@bunny-agent/manager";
import { describe, expect, it, vi } from "vitest";

/**
 * Real-execution integration tests for `DaytonaHandle.exec()`.
 *
 * Mocks only the `@daytona/sdk` boundary and wires `sandbox.process.start` to
 * actually run the generated shell command string through Node's real
 * `child_process` via `/bin/sh -c`, so the adapter's quoting/escaping, its
 * env/cwd channels and its exit-code handling are exercised against real POSIX
 * shell semantics instead of string assertions against the built command.
 *
 * All fixtures are harmless (`echo`, `printf`, `sleep`, `exit N`, a bogus
 * binary name) — no destructive commands, no real Daytona network calls.
 */

interface StartOptions {
  cwd?: string;
  env?: Record<string, string>;
  executionTimeoutSeconds?: number;
}

/** Runs `command` for real and reports it with the events that the Daytona SDK streams. */
function startRealProcess(command: string, options: StartOptions) {
  const child = spawn("/bin/sh", ["-c", command], {
    cwd: options.cwd,
    env: options.env,
    detached: true,
  });
  const events: unknown[] = [];
  const updates = new EventEmitter();
  const push = (event: unknown) => {
    events.push(event);
    updates.emit("update");
  };
  let timedOut = false;
  let ended = false;
  const end = (exitCode: number | null, signal: string | null) => {
    if (ended) return;
    ended = true;
    push({
      type: "state",
      result: {
        reason: timedOut ? "timed_out" : signal ? "signaled" : "exited",
        ...(exitCode !== null ? { exitCode } : {}),
        ...(signal ? { signal: signal.replace("SIG", "") } : {}),
      },
    });
  };

  for (const channel of ["stdout", "stderr"] as const) {
    child[channel].setEncoding("utf8");
    child[channel].on("data", (data) =>
      push({ type: "log", frame: { channel, data } }),
    );
  }
  // Like Daytona, report the end soon after the shell exits, although
  // background processes can keep the output open.
  child.on("exit", (...status) => setTimeout(() => end(...status), 200));
  child.on("close", (...status) => {
    end(...status);
    push({ type: "eof" });
  });
  if (options.executionTimeoutSeconds) {
    setTimeout(() => {
      timedOut = true;
      killGroup(child, "SIGKILL");
    }, options.executionTimeoutSeconds * 1000);
  }

  return {
    id: "proc-1",
    child,
    kill: vi.fn(async ({ signal }: { signal: string }) =>
      killGroup(child, `SIG${signal}` as NodeJS.Signals),
    ),
    async *streamLogs({ signal }: { signal?: AbortSignal } = {}) {
      while (true) {
        while (events.length > 0) {
          const event = events.shift() as { type: string };
          yield event;
          if (event.type === "eof") return;
        }
        await once(updates, "update", { signal });
      }
    },
  };
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals) {
  if (child.exitCode === null && child.signalCode === null) {
    process.kill(-child.pid!, signal);
  }
}

/** A process that reports the given events without running anything. */
function fakeProcess(...events: unknown[]) {
  return {
    id: "proc-fake",
    kill: vi.fn().mockResolvedValue(undefined),
    async *streamLogs() {
      for (const event of events) {
        if (event instanceof Error) throw event;
        yield event;
      }
    },
  };
}

/**
 * Builds a DaytonaSandbox whose underlying client actually runs shell
 * commands via real child_process, returning `SandboxExecError` re-resolved
 * through the same reset module graph as the dynamically imported adapter
 * so `instanceof` checks compare the same class identity.
 */
async function createRealShellSandbox(workdir?: string) {
  vi.resetModules();
  const start = vi.fn(async (command: string, options: StartOptions) =>
    startRealProcess(command, options),
  );

  const mockSandbox = {
    id: "real-daytona-1",
    state: "started",
    refreshData: vi.fn().mockResolvedValue(undefined),
    updateLifecyclePolicy: vi.fn().mockResolvedValue({}),
    resetIdleTimer: vi.fn().mockResolvedValue({}),
    // Used by attach() to prepare the workdir
    exec: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" }),
    process: { start },
  };

  vi.doMock("@daytona/sdk", () => ({
    Daytona: vi.fn().mockImplementation(() => ({
      v2: { findByName: vi.fn().mockResolvedValue([mockSandbox]) },
    })),
  }));

  const { DaytonaSandbox } = await import("../daytona-sandbox.js");
  const { SandboxExecError } = await import("@bunny-agent/manager");
  process.env.DAYTONA_API_KEY = "test-api-key";
  // `name` + an already-"started" mock sandbox makes attach() skip
  // initializeSandbox() entirely (see attach()'s `existing` branch) —
  // these tests only exercise exec(), not sandbox initialization/npm
  // install. Skipping init also makes it safe to pass a malicious
  // `workdir`: initializeSandbox() interpolates `this.workdir` unescaped
  // into shell commands (e.g. the template-copy step), which would be a
  // second, pre-existing injection site if init ran — out of scope here
  // since workdir is trusted deployment config, not request-time input
  // funneled through exec()'s command/env/argv.
  const sandbox = new DaytonaSandbox({
    name: "existing-for-test",
    ...(workdir !== undefined ? { workdir } : {}),
  });
  const attached = await sandbox.attach();
  const handle = {
    ...attached,
    exec: (command: string[], opts?: Parameters<typeof attached.exec>[1]) =>
      attached.exec(command, { cwd: "/tmp", ...opts }),
  };
  return { handle, SandboxExecError, start };
}

type Handle = Awaited<ReturnType<typeof createRealShellSandbox>>["handle"];

async function collectExec(
  handle: Handle,
  command: string[],
  opts?: Parameters<Handle["exec"]>[1],
): Promise<{ chunks: string[]; error: unknown }> {
  const chunks: string[] = [];
  try {
    for await (const chunk of handle.exec(command, opts)) {
      chunks.push(new TextDecoder().decode(chunk));
    }
    return { chunks, error: null };
  } catch (error) {
    return { chunks, error };
  }
}

describe("DaytonaHandle.exec — real shell execution", () => {
  it("redacts split call secrets and bounds real stderr without log/cause exposure", async () => {
    const { handle } = await createRealShellSandbox();
    const secret = "daytona-private-secret";
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await collectExec(
        handle,
        [
          process.execPath,
          "-e",
          "process.stderr.write(process.env.SECRET.slice(0,8)); setTimeout(()=>{process.stderr.write(process.env.SECRET.slice(8)+'界'.repeat(9000));process.exitCode=9},20)",
        ],
        { env: { SECRET: secret } },
      );
      const failure = result.error as SandboxExecErrorType;
      expect(failure.stderr).toContain("[redacted]");
      expect(Buffer.byteLength(failure.stderr!)).toBeLessThanOrEqual(4096);
      expect(failure.cause).toBeUndefined();
      expect(result.chunks).toEqual([]);
      expect(
        [
          failure.message,
          failure.stderr,
          ...log.mock.calls.flat(),
          ...errorLog.mock.calls.flat(),
        ].join(" "),
      ).not.toContain(secret);
    } finally {
      log.mockRestore();
      errorLog.mockRestore();
    }
  });
  it("passes all call env and cwd to the real child", async () => {
    const { handle } = await createRealShellSandbox();
    const value = "literal '$HOME' $(id)\nvalue";
    const result = await collectExec(
      handle,
      ["sh", "-c", 'printf \'%s|%s|\' "$CUSTOM" "$NODE_PATH"; pwd'],
      {
        env: { CUSTOM: value, NODE_PATH: value, PATH: "/usr/bin:/bin" },
        cwd: "/tmp",
      },
    );
    expect(result.error).toBeNull();
    expect(result.chunks.join("")).toBe(`${value}|${value}|/tmp\n`);
  });

  it("does not take an end without an exit code for a success", async () => {
    const { handle, start } = await createRealShellSandbox();
    start.mockResolvedValueOnce(
      fakeProcess({ type: "state", result: { reason: "lost" } }) as never,
    );
    expect((await collectExec(handle, ["echo", "test"])).error).toMatchObject({
      message: "Command ended without an exit code (lost)",
      code: "nonzero_exit",
      exitCode: null,
    });
  });

  it("rejects empty argv and invalid env before launch", async () => {
    const { handle, start } = await createRealShellSandbox();
    for (const command of [[], [""]])
      expect((await collectExec(handle, command)).error).toMatchObject({
        code: "spawn_failed",
      });
    expect(
      (
        await collectExec(handle, ["echo", "test"], {
          env: { "BAD;KEY": "test" },
        })
      ).error,
    ).toMatchObject({ code: "spawn_failed" });
    expect(start).not.toHaveBeenCalled();
  });
  it("delivers stdout from a normal command", async () => {
    const { handle } = await createRealShellSandbox();
    const { chunks, error } = await collectExec(handle, [
      "echo",
      "hello world",
    ]);
    expect(error).toBeNull();
    expect(chunks.join("")).toContain("hello world");
  });

  it("passes argv containing spaces through unmodified", async () => {
    const { handle } = await createRealShellSandbox();
    const { chunks, error } = await collectExec(handle, [
      "printf",
      "%s|%s",
      "arg one",
      "arg two with  double space",
    ]);
    expect(error).toBeNull();
    expect(chunks.join("")).toBe("arg one|arg two with  double space");
  });

  it("never executes command substitution embedded in a malicious workdir value", async () => {
    const marker = `pwn-daytona-${process.pid}-${Date.now()}`;
    const maliciousValue = `\`touch /tmp/${marker}.txt\`; $(echo pwned)`;

    // NODE_PATH and PATH are derived from `workdir`. They travel through the
    // process's own env channel, so no shell ever parses them.
    const { handle } = await createRealShellSandbox(
      `/workspace-${maliciousValue}`,
    );
    const { chunks, error } = await collectExec(handle, [
      "sh",
      "-c",
      `test -f /tmp/${marker}.txt && echo EXISTS || echo MISSING`,
    ]);
    expect(error).toBeNull();
    expect(chunks.join("")).toContain("MISSING");
  });

  it("exports a malicious PATH value derived from workdir and the command sees the literal value, not an executed one", async () => {
    const maliciousSuffix = "`id`; $(whoami); $HOME";
    const { handle } = await createRealShellSandbox(
      `/workspace-${maliciousSuffix}`,
    );
    const { chunks, error } = await collectExec(handle, [
      "sh",
      "-c",
      "printf '%s' \"$PATH\"",
    ]);
    expect(error).toBeNull();
    expect(chunks.join("")).toBe(
      `/workspace-${maliciousSuffix}/node_modules/.bin:/usr/local/bin:/usr/bin:/bin`,
    );
  });

  it("never yields stderr content into the stdout protocol stream", async () => {
    const { handle } = await createRealShellSandbox();
    const { chunks, error } = await collectExec(handle, [
      "sh",
      "-c",
      "echo ON_STDOUT; echo ON_STDERR 1>&2",
    ]);
    expect(error).toBeNull();
    const combined = chunks.join("");
    expect(combined).toContain("ON_STDOUT");
    expect(combined).not.toContain("ON_STDERR");
  });

  it("never yields stderr even when the command exits nonzero", async () => {
    const { handle, SandboxExecError } = await createRealShellSandbox();
    const { chunks, error } = await collectExec(handle, [
      "sh",
      "-c",
      "echo ON_STDOUT; echo ON_STDERR 1>&2; exit 1",
    ]);
    expect(error).toBeInstanceOf(SandboxExecError);
    const combined = chunks.join("");
    expect(combined).toContain("ON_STDOUT");
    expect(combined).not.toContain("ON_STDERR");
  });

  it("throws SandboxExecError with the real exit code and captured stderr on nonzero exit", async () => {
    const { handle, SandboxExecError } = await createRealShellSandbox();
    const { error } = await collectExec(handle, [
      "sh",
      "-c",
      "echo failure detail: line 1 1>&2; exit 42",
    ]);
    expect(error).toBeInstanceOf(SandboxExecError);
    const execError = error as SandboxExecErrorType;
    expect(execError.code).toBe("nonzero_exit");
    expect(execError.exitCode).toBe(42);
    expect(execError.stderr).toBe("failure detail: line 1\n");
    expect(execError.retryable).toBe(false);
  });

  it("surfaces a missing executable as a nonzero exit (shell reports 127), not a silent success", async () => {
    const { handle, SandboxExecError } = await createRealShellSandbox();
    const { chunks, error } = await collectExec(handle, [
      "this-binary-does-not-exist-anywhere",
    ]);
    expect(chunks.join("")).toBe("");
    expect(error).toBeInstanceOf(SandboxExecError);
    const execError = error as SandboxExecErrorType;
    expect(execError.code).toBe("nonzero_exit");
    expect(execError.exitCode).toBe(127);
  });

  it("delivers already-yielded stdout chunks before throwing on a later nonzero exit", async () => {
    const { handle, SandboxExecError } = await createRealShellSandbox();
    const { chunks, error } = await collectExec(handle, [
      "sh",
      "-c",
      "echo partial-output-before-failure; exit 7",
    ]);
    expect(chunks.join("")).toContain("partial-output-before-failure");
    expect(error).toBeInstanceOf(SandboxExecError);
    expect((error as SandboxExecErrorType).exitCode).toBe(7);
  });

  it("finishes cleanly on exit 0 with no error", async () => {
    const { handle } = await createRealShellSandbox();
    const { chunks, error } = await collectExec(handle, [
      "sh",
      "-c",
      "echo ok; exit 0",
    ]);
    expect(error).toBeNull();
    expect(chunks.join("")).toContain("ok");
  });

  it("sets IS_SANDBOX, which Claude Code needs as root, unless the caller does", async () => {
    const { handle } = await createRealShellSandbox();
    const command = ["sh", "-c", 'printf %s "$IS_SANDBOX"'];
    expect((await collectExec(handle, command)).chunks.join("")).toBe("1");
    const own = await collectExec(handle, command, {
      env: { IS_SANDBOX: "0" },
    });
    expect(own.chunks.join("")).toBe("0");
  });

  it("ends with the command, not with a background process that keeps the output open", async () => {
    const { handle } = await createRealShellSandbox();
    const startedAt = Date.now();
    const { chunks, error } = await collectExec(handle, [
      "sh",
      "-c",
      "(sleep 3; echo late) & echo now",
    ]);
    expect(error).toBeNull();
    expect(chunks.join("")).toBe("now\n");
    expect(Date.now() - startedAt).toBeLessThan(2500);
  });

  it("reports a command that runs into the timeout", async () => {
    const { handle } = await createRealShellSandbox();
    const { chunks, error } = await collectExec(
      handle,
      ["sh", "-c", "echo before; sleep 10"],
      { timeout: 300 },
    );
    expect(chunks.join("")).toBe("before\n");
    expect(error).toMatchObject({ code: "timeout", exitCode: null });
  });

  it("stops the command and ends the output when the signal aborts", async () => {
    const { handle, start } = await createRealShellSandbox();
    const controller = new AbortController();
    const chunks: string[] = [];
    for await (const chunk of handle.exec(
      ["sh", "-c", "echo started; sleep 10; echo finished"],
      { signal: controller.signal },
    )) {
      chunks.push(new TextDecoder().decode(chunk));
      controller.abort();
    }

    expect(chunks.join("")).toBe("started\n");
    const command = await start.mock.results[0].value;
    expect(command.kill.mock.calls).toEqual([
      [{ signal: "TERM", escalateAfterSeconds: 5 }],
    ]);
    await vi.waitFor(() => expect(command.child.signalCode).toBe("SIGTERM"));
  });

  it("stops the command on abort even if the caller has stopped reading", async () => {
    const { handle, start } = await createRealShellSandbox();
    const controller = new AbortController();
    for await (const _ of handle.exec(["sh", "-c", "echo started; sleep 10"], {
      signal: controller.signal,
    })) {
      break;
    }
    const command = await start.mock.results[0].value;
    expect(command.kill).not.toHaveBeenCalled();

    controller.abort();

    expect(command.kill).toHaveBeenCalledTimes(1);
  });

  it("does not start a command when the signal has already aborted", async () => {
    const { handle, start } = await createRealShellSandbox();
    const { chunks, error } = await collectExec(handle, ["echo", "test"], {
      signal: AbortSignal.abort(),
    });
    expect(chunks).toEqual([]);
    expect(error).toBeNull();
    expect(start).not.toHaveBeenCalled();
  });

  it("stops the command when its output can no longer be read", async () => {
    const { handle, start, SandboxExecError } = await createRealShellSandbox();
    const command = fakeProcess(
      { type: "log", frame: { channel: "stdout", data: "partial" } },
      new Error("process log stream failed before eof"),
    );
    start.mockResolvedValueOnce(command as never);

    const { chunks, error } = await collectExec(handle, ["echo", "test"]);

    expect(chunks.join("")).toBe("partial");
    expect(error).toBeInstanceOf(SandboxExecError);
    expect((error as Error).message).toBe(
      "process log stream failed before eof",
    );
    expect(command.kill).toHaveBeenCalledTimes(1);
  });
});
