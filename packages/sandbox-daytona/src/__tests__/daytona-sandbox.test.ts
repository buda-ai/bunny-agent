import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  ConflictError,
  FeatureNotEnabledError,
  FileAccessDeniedError,
  NotFoundError,
  QueueTimeoutError,
  SandboxTerminalStateError,
} from "@daytona/sdk/v2";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaytonaSandbox } from "../daytona-sandbox.js";

// Only the client is mocked. The errors come from the real SDK, because the
// adapter tells them apart by class.
const client = vi.hoisted(() => ({
  config: undefined as unknown,
  findByName: vi.fn(),
  create: vi.fn(),
  delete: vi.fn(),
  images: { pull: vi.fn() },
  volumes: { get: vi.fn(), create: vi.fn() },
}));

vi.mock("@daytona/sdk", () => ({
  Daytona: class {
    v2 = client;
    constructor(config: unknown) {
      client.config = config;
    }
  },
}));

const ONE_DAY = 86_400;

/** A sandbox that settles as soon as the adapter starts it or waits for it. */
function fakeSandbox(state = "started", startPending = false) {
  const sandbox = {
    id: "sbx_1",
    state,
    startPending,
    refreshData: vi.fn(),
    start: vi.fn(async () => {
      sandbox.state = "started";
    }),
    resume: vi.fn(async () => {
      sandbox.state = "started";
    }),
    wait: vi.fn(async ({ until }: { until: string | string[] }) => {
      sandbox.state = until === "started" ? "started" : "stopped";
    }),
    delete: vi.fn(),
    updateLifecyclePolicy: vi.fn(),
    resetIdleTimer: vi.fn(),
    exec: vi.fn().mockResolvedValue({
      exitCode: 0,
      reason: "exited",
      stdout: "",
      stderr: "",
    }),
    fs: {
      writeMany: vi.fn().mockResolvedValue({ files: [], errors: [] }),
      readBytes: vi.fn(),
    },
  };
  return sandbox;
}

const createOptions = () => client.create.mock.calls[0][1];
const commands = (sandbox: ReturnType<typeof fakeSandbox>): string[] =>
  sandbox.exec.mock.calls.map(([command]) => command);

describe("DaytonaSandbox", () => {
  let created: ReturnType<typeof fakeSandbox>;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.DAYTONA_API_KEY = "test-api-key";
    created = fakeSandbox();
    client.findByName.mockResolvedValue([]);
    client.create.mockResolvedValue(created);
    client.delete.mockResolvedValue(undefined);
    client.images.pull.mockResolvedValue({ id: "img_node" });
    client.volumes.get.mockResolvedValue({ id: "vol_1", type: "disk" });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("attach", () => {
    it("should throw error when DAYTONA_API_KEY is not set", async () => {
      delete process.env.DAYTONA_API_KEY;

      await expect(new DaytonaSandbox().attach()).rejects.toThrow(
        /Daytona API key not found/,
      );
      expect(client.create).not.toHaveBeenCalled();
    });

    it("should prefer the apiKey option over DAYTONA_API_KEY", async () => {
      await new DaytonaSandbox({ snapshot: "agent" }).attach();
      expect(client.config).toEqual({ apiKey: "test-api-key" });

      await new DaytonaSandbox({ snapshot: "agent", apiKey: "mine" }).attach();
      expect(client.config).toEqual({ apiKey: "mine" });
    });

    it("should return same handle when attach() is called multiple times", async () => {
      const sandbox = new DaytonaSandbox({ name: "my-sandbox" });

      const handle = await sandbox.attach();

      expect(await sandbox.attach()).toBe(handle);
      expect(sandbox.getHandle()).toBe(handle);
      expect(handle.getSandboxId()).toBe("sbx_1");
      expect(client.create).toHaveBeenCalledTimes(1);
    });

    it("should install the runner on a Node.js image without a snapshot", async () => {
      const sandbox = new DaytonaSandbox({ env: { KEY: "value" } });

      await sandbox.attach();

      expect(client.images.pull).toHaveBeenCalledWith("node:24", {
        timeoutSeconds: 300,
      });
      expect(client.create).toHaveBeenCalledWith(
        "img_node",
        expect.objectContaining({ env: { KEY: "value" } }),
      );
      expect(commands(created)).toContainEqual(
        expect.stringMatching(
          /^cd \/workspace && npm install .*@bunny-agent\/runner-cli@latest/,
        ),
      );
      expect(sandbox.getRunnerCommand()).toEqual([
        "/workspace/node_modules/.bin/bunny-agent-runner",
        "run",
      ]);
    });

    it("should use the image with the snapshot's name and skip the install", async () => {
      const sandbox = new DaytonaSandbox({
        snapshot: "vikadata/bunny-agent:0.1.0",
      });

      await sandbox.attach();

      expect(client.create.mock.calls[0][0]).toBe("vikadata-bunny-agent-0.1.0");
      expect(client.images.pull).not.toHaveBeenCalled();
      expect(commands(created).join("\n")).not.toContain("npm install");
      expect(sandbox.getRunnerCommand()).toEqual(["bunny-agent", "run"]);
    });

    it("should give the workdir and the volume to the image's user when it cannot write there", async () => {
      created.exec
        .mockResolvedValueOnce({ exitCode: 1, stdout: "1001\n", stderr: "" })
        .mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" });

      await new DaytonaSandbox({
        snapshot: "agent",
        volumeName: "my-volume",
        volumeMountPath: "/data",
      }).attach();

      expect(created.exec.mock.calls[1]).toEqual([
        "mkdir -p '/workspace' && chown 1001 '/workspace' && chown -R 1001 '/data'",
        expect.objectContaining({ user: "root" }),
      ]);
    });
  });

  describe("templates", () => {
    let templatesPath: string;

    beforeEach(() => {
      templatesPath = fs.mkdtempSync(path.join(os.tmpdir(), "daytona-"));
      fs.mkdirSync(path.join(templatesPath, ".claude"));
      fs.writeFileSync(path.join(templatesPath, "CLAUDE.md"), "hello");
      fs.writeFileSync(path.join(templatesPath, ".claude/a.json"), "{}");
    });

    afterEach(() => {
      fs.rmSync(templatesPath, { recursive: true });
    });

    it("should upload the templates to the workdir", async () => {
      await new DaytonaSandbox({ templatesPath, workdir: "/app" }).attach();

      expect(created.fs.writeMany.mock.calls).toEqual([
        [
          {
            "/app/CLAUDE.md": Buffer.from("hello"),
            "/app/.claude/a.json": Buffer.from("{}"),
          },
        ],
      ]);
    });

    it("should wait for files that are open elsewhere", async () => {
      // On a bucket volume, for example while another attach uploads them
      vi.useFakeTimers();
      const busy = new FileAccessDeniedError("/app/CLAUDE.md: denied");
      created.fs.writeMany
        .mockRejectedValueOnce(busy)
        .mockRejectedValueOnce(busy);

      const attached = new DaytonaSandbox({
        snapshot: "agent",
        templatesPath,
      }).attach();
      await vi.advanceTimersByTimeAsync(1000);

      expect((await attached).getSandboxId()).toBe("sbx_1");
      expect(created.fs.writeMany).toHaveBeenCalledTimes(3);
      expect(client.delete).not.toHaveBeenCalled();
    });

    it("should report files that it can never write", async () => {
      vi.useFakeTimers();
      const denied = new FileAccessDeniedError("/app/CLAUDE.md: denied");
      created.fs.writeMany.mockRejectedValue(denied);

      const attached = expect(
        new DaytonaSandbox({ snapshot: "agent", templatesPath }).attach(),
      ).rejects.toBe(denied);
      await vi.advanceTimersByTimeAsync(11_000);

      await attached;
    });

    it("should report any other failure at once", async () => {
      created.fs.writeMany.mockRejectedValue(new Error("no network"));

      await expect(
        new DaytonaSandbox({ snapshot: "agent", templatesPath }).attach(),
      ).rejects.toThrow("no network");

      expect(created.fs.writeMany).toHaveBeenCalledTimes(1);
    });
  });

  describe("start budget", () => {
    it("should limit the wait for free capacity to the timeout", async () => {
      await new DaytonaSandbox({ snapshot: "agent", timeout: 120 }).attach();

      expect(createOptions()).toMatchObject({
        createTimeoutSeconds: 120,
        waitSeconds: 130,
      });
    });

    it("should wait for up to one day when the timeout is 0", async () => {
      await new DaytonaSandbox({ snapshot: "agent", timeout: 0 }).attach();

      expect(createOptions()).toMatchObject({
        createTimeoutSeconds: ONE_DAY,
        waitSeconds: ONE_DAY + 10,
      });
    });

    it("should delete a sandbox that found no capacity in time, and not try again", async () => {
      const error = new QueueTimeoutError("sbx_failed", "error", {
        reason: "queue_timed_out",
        operation: "create",
      });
      client.create.mockRejectedValue(error);

      await expect(
        new DaytonaSandbox({ snapshot: "agent" }).attach(),
      ).rejects.toBe(error);

      expect(client.delete.mock.calls).toEqual([["sbx_failed"]]);
      expect(client.create).toHaveBeenCalledTimes(1);
    });

    it.each([
      "queued",
      "creating",
      "starting",
    ])("should delete a sandbox that is still %s when the time is up", async (state) => {
      client.create.mockResolvedValue(fakeSandbox(state));

      await expect(
        new DaytonaSandbox({ snapshot: "agent" }).attach(),
      ).rejects.toThrow(`did not start within 300s (state: ${state})`);

      expect(client.delete.mock.calls).toEqual([["sbx_1"]]);
    });

    it("should report the failed start even if the delete fails", async () => {
      client.create.mockResolvedValue(fakeSandbox("queued"));
      client.delete.mockRejectedValue(new Error("no network"));

      await expect(
        new DaytonaSandbox({ snapshot: "agent" }).attach(),
      ).rejects.toThrow("did not start within 300s");
    });

    it("should keep a sandbox that has run before", async () => {
      // A create with a known name returns the existing sandbox as it is
      client.create.mockResolvedValue(fakeSandbox("stopped"));

      await expect(
        new DaytonaSandbox({ snapshot: "agent", name: "known" }).attach(),
      ).rejects.toThrow("(state: stopped)");

      expect(client.delete).not.toHaveBeenCalled();
    });

    it("should delete a new sandbox when its setup fails", async () => {
      created.exec
        .mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" })
        .mockResolvedValueOnce({ exitCode: 1, stdout: "E404", stderr: "" });
      const sandbox = new DaytonaSandbox({ name: "my-sandbox" });

      await expect(sandbox.attach()).rejects.toThrow(
        "Failed to install @bunny-agent/runner-cli: E404",
      );

      expect(client.delete.mock.calls).toEqual([["sbx_1"]]);
      expect(sandbox.getHandle()).toBeNull();
    });

    it("should not take an install that ran out of time for a success", async () => {
      created.exec
        .mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" })
        .mockResolvedValueOnce({
          exitCode: undefined,
          reason: "timed_out",
          stdout: "",
          stderr: "",
        });

      await expect(new DaytonaSandbox().attach()).rejects.toThrow(
        "Failed to install @bunny-agent/runner-cli",
      );
    });
  });

  describe("lifetime", () => {
    it.each([
      {
        intervals: {},
        expected: {
          persistent: false,
          lifecyclePolicy: {
            timeoutSeconds: ONE_DAY,
            onTimeout: "delete",
            idleExpirySeconds: 15 * 60,
            onIdleTimeout: "delete",
          },
        },
      },
      {
        intervals: { autoStopInterval: 30, autoDeleteInterval: -1 },
        expected: {
          persistent: true,
          lifecyclePolicy: {
            timeoutSeconds: ONE_DAY,
            onTimeout: "stop",
            idleExpirySeconds: 30 * 60,
            onIdleTimeout: "stop",
          },
        },
      },
      {
        intervals: { autoStopInterval: 15, autoDeleteInterval: 60 },
        expected: {
          persistent: true,
          lifecyclePolicy: {
            timeoutSeconds: ONE_DAY,
            onTimeout: "stop",
            idleExpirySeconds: 75 * 60,
            onIdleTimeout: "delete",
          },
        },
      },
      {
        intervals: { autoStopInterval: 0, autoDeleteInterval: -1 },
        expected: {
          persistent: true,
          lifecyclePolicy: {
            timeoutSeconds: ONE_DAY,
            onTimeout: "stop",
            idleExpirySeconds: -1,
          },
        },
      },
    ])("should translate $intervals", async ({ intervals, expected }) => {
      await new DaytonaSandbox({ snapshot: "agent", ...intervals }).attach();

      const { persistent, lifecyclePolicy } = createOptions();
      expect({ persistent, lifecyclePolicy }).toEqual(expected);
    });
  });

  describe("DaytonaSandbox Reuse", () => {
    const attachTo = async (sandbox: ReturnType<typeof fakeSandbox>) => {
      client.findByName.mockResolvedValue([sandbox]);
      return await new DaytonaSandbox({
        name: "my-sandbox",
        snapshot: "agent",
        timeout: 60,
      }).attach();
    };

    it("should reuse a running sandbox and renew its timeouts", async () => {
      const sandbox = fakeSandbox();

      const handle = await attachTo(sandbox);

      expect(client.findByName).toHaveBeenCalledWith("my-sandbox");
      expect(handle.getSandboxId()).toBe("sbx_1");
      expect(sandbox.updateLifecyclePolicy).toHaveBeenCalledWith({
        timeoutSeconds: ONE_DAY,
      });
      expect(sandbox.resetIdleTimer).toHaveBeenCalled();
      expect(sandbox.start).not.toHaveBeenCalled();
      expect(client.create).not.toHaveBeenCalled();
    });

    it("should start a stopped sandbox and limit its wait for free capacity", async () => {
      const sandbox = fakeSandbox("stopped");

      await attachTo(sandbox);

      expect(sandbox.start).toHaveBeenCalledWith({
        timeoutSeconds: 70,
        queueTimeoutSeconds: 60,
      });
    });

    it("should resume a paused sandbox", async () => {
      const sandbox = fakeSandbox("paused");

      await attachTo(sandbox);

      expect(sandbox.resume).toHaveBeenCalledWith({
        timeoutSeconds: 70,
        queueTimeoutSeconds: 60,
      });
      expect(sandbox.start).not.toHaveBeenCalled();
    });

    it("should wait for a stop to finish before it starts the sandbox", async () => {
      const sandbox = fakeSandbox("stopping");

      await attachTo(sandbox);

      expect(sandbox.wait.mock.calls).toEqual([
        [{ until: ["started", "stopped", "paused"], timeoutSeconds: 70 }],
      ]);
      expect(sandbox.start).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["stopped", true],
      ["queued", false],
      ["creating", true],
      ["starting", false],
    ])("should wait for the start that is on its way (state: %s, pending: %s)", async (state, startPending) => {
      const sandbox = fakeSandbox(state, startPending);

      await attachTo(sandbox);

      expect(sandbox.wait.mock.calls).toEqual([
        [{ until: "started", timeoutSeconds: 70 }],
      ]);
      expect(sandbox.start).not.toHaveBeenCalled();
    });

    it("should wait for the start of another client", async () => {
      const sandbox = fakeSandbox("stopped");
      sandbox.start.mockRejectedValue(
        new ConflictError("sandbox is assigned, not startable"),
      );

      await attachTo(sandbox);

      expect(sandbox.start).toHaveBeenCalledTimes(1);
      expect(sandbox.wait).toHaveBeenCalledWith({
        until: "started",
        timeoutSeconds: 70,
      });
    });

    it("should not wait for a sandbox that failed to start", async () => {
      const sandbox = fakeSandbox("stopped");
      const error = new SandboxTerminalStateError("sbx_1", "error");
      sandbox.start.mockRejectedValue(error);

      await expect(attachTo(sandbox)).rejects.toBe(error);

      expect(sandbox.wait).not.toHaveBeenCalled();
    });

    it("should keep the sandbox when there is no capacity to start it", async () => {
      const sandbox = fakeSandbox("stopped");
      const error = new QueueTimeoutError("sbx_1", "stopped", {
        operation: "start",
      });
      sandbox.start.mockRejectedValue(error);

      await expect(attachTo(sandbox)).rejects.toBe(error);

      expect(sandbox.start).toHaveBeenCalledTimes(1);
      expect(sandbox.wait).not.toHaveBeenCalled();
      expect(sandbox.delete).not.toHaveBeenCalled();
      expect(client.delete).not.toHaveBeenCalled();
      expect(client.create).not.toHaveBeenCalled();
    });

    it("should keep an existing sandbox when its setup fails", async () => {
      const sandbox = fakeSandbox();
      sandbox.exec.mockRejectedValue(new Error("no network"));

      await expect(attachTo(sandbox)).rejects.toThrow("no network");

      expect(client.delete).not.toHaveBeenCalled();
    });

    it.each([
      "error",
      "destroying",
      "destroyed",
    ])("should replace a sandbox in state %s", async (state) => {
      const sandbox = fakeSandbox(state);

      await attachTo(sandbox);

      // Until it is gone, a create with its name returns the old sandbox
      expect(sandbox.delete.mock.invocationCallOrder[0]).toBeLessThan(
        client.create.mock.invocationCallOrder[0],
      );
      expect(createOptions()).toMatchObject({ name: "my-sandbox" });
    });

    it("should create a sandbox when the one it found is gone", async () => {
      const sandbox = fakeSandbox();
      sandbox.refreshData.mockRejectedValue(new NotFoundError("not found"));

      await attachTo(sandbox);

      expect(client.create).toHaveBeenCalledTimes(1);
    });

    it("should use the sandbox that another attach has just created", async () => {
      // The create is refused, because that attach has other options, and the
      // search finds the new sandbox a moment later
      vi.useFakeTimers();
      client.findByName
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValue([fakeSandbox("creating")]);
      client.create.mockRejectedValue(
        new ConflictError("idempotency key belongs to a different request"),
      );

      const attached = new DaytonaSandbox({
        name: "my-sandbox",
        snapshot: "agent",
      }).attach();
      await vi.advanceTimersByTimeAsync(1000);

      expect((await attached).getSandboxId()).toBe("sbx_1");
      expect(client.create).toHaveBeenCalledTimes(2);
    });

    it("should report a conflict that does not go away", async () => {
      vi.useFakeTimers();
      const conflict = new ConflictError("volume is attached elsewhere");
      client.create.mockRejectedValue(conflict);

      const attached = expect(
        new DaytonaSandbox({ name: "my-sandbox", snapshot: "agent" }).attach(),
      ).rejects.toBe(conflict);
      await vi.advanceTimersByTimeAsync(11_000);

      await attached;
    });

    it("should not create a second sandbox when the lookup fails", async () => {
      client.findByName.mockRejectedValue(new Error("no network"));

      await expect(
        new DaytonaSandbox({ name: "my-sandbox" }).attach(),
      ).rejects.toThrow("no network");

      expect(client.create).not.toHaveBeenCalled();
    });

    it("should always create a sandbox without a name", async () => {
      await new DaytonaSandbox({ snapshot: "agent" }).attach();

      expect(client.findByName).not.toHaveBeenCalled();
      expect(client.create).toHaveBeenCalledTimes(1);
    });
  });

  describe("DaytonaSandbox Volume Persistence", () => {
    it("should get or create the volume and mount it", async () => {
      await new DaytonaSandbox({
        snapshot: "agent",
        volumeName: "my-volume",
        volumeMountPath: "/custom/path",
      }).attach();

      expect(client.volumes.get).toHaveBeenCalledWith("my-volume", {
        create: true,
      });
      expect(createOptions().volumes).toEqual([
        { volumeId: "vol_1", mountPath: "/custom/path" },
      ]);
    });

    it("should create a bucket volume when disk volumes are not enabled", async () => {
      client.volumes.get.mockRejectedValue(
        new FeatureNotEnabledError("feature 'disk_volumes' is not enabled"),
      );
      client.volumes.create.mockResolvedValue({ id: "vol_2", type: "bucket" });

      await new DaytonaSandbox({
        snapshot: "agent",
        volumeName: "my-volume",
      }).attach();

      expect(client.volumes.create).toHaveBeenCalledWith({
        name: "my-volume",
        type: "bucket",
      });
      expect(createOptions().volumes).toEqual([
        { volumeId: "vol_2", mountPath: "/bunny-agent" },
      ]);
    });

    it("should use the bucket volume that another attach has just created", async () => {
      vi.useFakeTimers();
      client.volumes.get
        .mockRejectedValueOnce(
          new FeatureNotEnabledError("feature 'disk_volumes' is not enabled"),
        )
        .mockResolvedValueOnce({ id: "vol_3", type: "bucket" });
      client.volumes.create.mockRejectedValue(
        new ConflictError("a volume named 'my-volume' already exists"),
      );

      const attached = new DaytonaSandbox({
        snapshot: "agent",
        volumeName: "my-volume",
      }).attach();
      await vi.advanceTimersByTimeAsync(1000);

      await attached;
      expect(createOptions().volumes).toEqual([
        { volumeId: "vol_3", mountPath: "/bunny-agent" },
      ]);
    });

    it("should not create a sandbox when the volume cannot be used", async () => {
      client.volumes.get.mockRejectedValue(new Error("forbidden"));

      await expect(
        new DaytonaSandbox({
          snapshot: "agent",
          volumeName: "my-volume",
        }).attach(),
      ).rejects.toThrow("forbidden");

      expect(client.volumes.create).not.toHaveBeenCalled();
      expect(client.create).not.toHaveBeenCalled();
    });
  });

  describe("files", () => {
    const attach = () => new DaytonaSandbox({ snapshot: "agent" }).attach();

    it("should upload strings and bytes to absolute paths", async () => {
      const handle = await attach();

      await handle.upload(
        [
          { path: "a.txt", content: "你好" },
          { path: "sub/b.bin", content: new Uint8Array([255, 0]) },
        ],
        "data",
      );

      expect(created.fs.writeMany).toHaveBeenCalledWith({
        "/workspace/data/a.txt": new TextEncoder().encode("你好"),
        "/workspace/data/sub/b.bin": new Uint8Array([255, 0]),
      });
    });

    it("should report files that could not be written", async () => {
      created.fs.writeMany.mockResolvedValue({
        files: [],
        errors: ["/proc/a: permission denied"],
      });
      const handle = await attach();

      await expect(
        handle.upload([{ path: "a", content: "" }], "/proc"),
      ).rejects.toThrow(
        "Failed to upload to /proc: /proc/a: permission denied",
      );
    });

    it("should not send an empty upload", async () => {
      const handle = await attach();

      await handle.upload([], "/workspace");

      expect(created.fs.writeMany).not.toHaveBeenCalled();
    });

    it("should read a file", async () => {
      created.fs.readBytes.mockResolvedValue(new TextEncoder().encode("你好"));
      const handle = await attach();

      expect(await handle.readFile("notes/a.md")).toBe("你好");
      expect(created.fs.readBytes).toHaveBeenCalledWith(
        "/workspace/notes/a.md",
      );
    });
  });
});
