import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSiteArchive,
  readSiteBuildRequest,
  SITE_BUILD_CAPABILITY,
} from "../routes/site-build.js";
import type { AppState } from "../utils.js";

// These protocols are unrelated to builds. The real HTTP adapters and build
// subprocess run below without initializing model runtimes or durable journals.
vi.mock("@bunny-agent/server-acp", () => ({
  createAcpHttpServer: () => ({ mountPath: "/api/acp" }),
}));
vi.mock("@bunny-agent/server-ai-sdk", () => ({
  createAiSdkCodingServers: () => ({
    run: { mountPath: "/api/coding/run" },
    control: { mountPath: "/api/coding/control" },
    registry: { supportsDurableControl: async () => false },
  }),
}));
vi.mock("@bunny-agent/runner-harness", () => ({
  resolveSearchContractCapabilities: () => ({ version: 1 }),
}));

const directories: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
  vi.unstubAllEnvs();
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "bunny-site-build-"));
  directories.push(root);
  const project = path.join(root, "test.app");
  await mkdir(path.join(project, "public"), { recursive: true });
  await mkdir(path.join(project, "node_modules/.bin"), { recursive: true });
  await writeFile(
    path.join(project, "buda.app.json"),
    JSON.stringify({ framework: "static" }),
  );
  await writeFile(
    path.join(project, "public/index.html"),
    "<h1>portable-site-build</h1>",
  );
  const tool = path.join(project, "node_modules/.bin/wrangler");
  await writeFile(
    tool,
    `#!${process.execPath}
const fs = require('node:fs'); const path = require('node:path');
const args = process.argv.slice(2);
if (!args.includes('--dry-run') || args.includes('--dispatch-namespace')) process.exit(2);
const outdir = args[args.indexOf('--outdir') + 1];
fs.mkdirSync(outdir, {recursive:true});
fs.writeFileSync(path.join(outdir, 'index.js'), 'export default ' + JSON.stringify({env: process.env,args}) + ';');
`,
    { mode: 0o755 },
  );
  return {
    root,
    project,
    tool,
    state: { root, volumesRoot: path.join(root, "volumes") } satisfies AppState,
  };
}

/** Read a conventional ZIP with Node's independent raw-DEFLATE decoder. */
function zipFiles(zip: Buffer) {
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (zip.readUInt32LE(offset) === 0x04034b50) {
    const compressed = zip.readUInt32LE(offset + 18);
    const filenameLength = zip.readUInt16LE(offset + 26);
    const extraLength = zip.readUInt16LE(offset + 28);
    const name = zip
      .subarray(offset + 30, offset + 30 + filenameLength)
      .toString();
    const start = offset + 30 + filenameLength + extraLength;
    const bytes = inflateRawSync(zip.subarray(start, start + compressed));
    expect(bytes.length).toBe(zip.readUInt32LE(offset + 22));
    entries.set(name, bytes);
    offset = start + compressed;
  }
  expect(zip.readUInt32LE(offset)).toBe(0x02014b50);
  return entries;
}

async function isProcessRunning(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
  if (process.platform !== "linux") return true;
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
    // Linux retains a terminated process's PID until its parent reaps it.
    // kill(pid, 0) succeeds for zombies even though they cannot execute work.
    return state !== "Z" && state !== "X";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

describe("credential-free site build", () => {
  it("returns a portable ZIP and the actual child never receives account or runtime credentials", async () => {
    const { state, project } = await fixture();
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "SENTINEL_ACCOUNT_TOKEN");
    vi.stubEnv("RUNTIME_API_KEY", "SENTINEL_RUNTIME_TOKEN");
    vi.stubEnv("NODE_OPTIONS", "--require=/SENTINEL_HOST_MODULE");
    const archive = await buildSiteArchive(state, { projectDir: project });
    const files = zipFiles(archive);
    const manifest = JSON.parse(files.get("manifest.json")!.toString());
    expect(manifest).toMatchObject({
      version: 1,
      framework: "static",
      mainModule: "index.js",
    });
    expect(files.get("assets/index.html")!.toString()).toContain(
      "portable-site-build",
    );
    const module = files.get("modules/index.js")!.toString();
    expect(module).toContain("--dry-run");
    expect(module).not.toContain("SENTINEL_");
    expect(module).not.toContain("CLOUDFLARE_API_TOKEN");
    expect(module).not.toContain("RUNTIME_API_KEY");
    expect(await readFile(path.join(project, "buda.app.json"), "utf8")).toBe(
      '{"framework":"static"}',
    );
  });

  it.each([
    { env: { CLOUDFLARE_API_TOKEN: "secret" } },
    { scriptName: "operator-selected-target" },
    { namespace: "account-namespace" },
  ])("rejects upload/credential fields: %j", async (extra) => {
    const { state, project } = await fixture();
    await expect(
      buildSiteArchive(state, { projectDir: project, ...extra }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("rejects paths outside mounted roots", async () => {
    const { state } = await fixture();
    await expect(
      buildSiteArchive(state, { projectDir: os.tmpdir() }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("does not echo arbitrary child stderr on failure", async () => {
    const { state, project, tool } = await fixture();
    await writeFile(
      tool,
      `#!${process.execPath}\nconsole.error('SENTINEL_SECRET_LOG');process.exit(1);`,
      { mode: 0o755 },
    );
    await expect(
      buildSiteArchive(state, { projectDir: project }),
    ).rejects.toMatchObject({
      status: 422,
      message: expect.not.stringContaining("SENTINEL_"),
    });
  });

  it("kills build descendants and removes temporary files when cancelled", async () => {
    const { state, project, tool } = await fixture();
    const marker = path.join(project, "running-child.pid");
    await writeFile(
      tool,
      `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid));setInterval(()=>{},1000);`,
      { mode: 0o755 },
    );
    const temporaryBefore = (await readdir(os.tmpdir())).filter((name) =>
      name.startsWith("bunny-site-build-"),
    );
    const controller = new AbortController();
    const building = buildSiteArchive(
      state,
      { projectDir: project },
      controller.signal,
    );
    const failure = expect(building).rejects.toMatchObject({ status: 499 });
    let child = 0;
    try {
      await vi.waitFor(
        async () => {
          child = Number(await readFile(marker, "utf8"));
          expect(child).toBeGreaterThan(0);
        },
        { timeout: 2000, interval: 25 },
      );
      expect(await isProcessRunning(child)).toBe(true);
    } finally {
      controller.abort();
    }
    await failure;
    await vi.waitFor(
      async () => expect(await isProcessRunning(child)).toBe(false),
      { timeout: 2000, interval: 25 },
    );
    const temporaryAfter = (await readdir(os.tmpdir())).filter((name) =>
      name.startsWith("bunny-site-build-"),
    );
    expect(temporaryAfter.sort()).toEqual(temporaryBefore.sort());
  });

  it("caps request bytes before JSON parsing and does not echo invalid content", async () => {
    async function* oversized() {
      yield Buffer.alloc(8193, 97);
    }
    await expect(readSiteBuildRequest(oversized())).rejects.toMatchObject({
      status: 413,
    });
    async function* malformed() {
      yield Buffer.from("SENTINEL_INVALID_JSON");
    }
    await expect(readSiteBuildRequest(malformed())).rejects.toMatchObject({
      status: 400,
      message: "Site build request must be valid JSON.",
    });
  });
});

for (const kind of ["standalone", "nextjs"] as const) {
  it(`${kind} advertises the build protocol and returns raw ZIP bytes`, async () => {
    const { state, project } = await fixture();
    let request: (pathname: string, init?: RequestInit) => Promise<Response>;
    if (kind === "nextjs") {
      const { createNextHandler } = await import("../nextjs.js");
      const handler = createNextHandler({ root: state.root });
      request = (pathname, init) =>
        handler(new Request(`http://localhost/api/daemon${pathname}`, init));
    } else {
      const { createDaemon } = await import("../server.js");
      const server = createDaemon({
        host: "127.0.0.1",
        port: 0,
        root: state.root,
      });
      servers.push(server);
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("Missing test HTTP port");
      request = (pathname, init) =>
        fetch(`http://127.0.0.1:${address.port}${pathname}`, init);
    }
    const health = await (await request("/healthz")).json();
    expect(health.data.capabilities.siteBuild).toEqual(SITE_BUILD_CAPABILITY);
    const response = await request("/api/site/build", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectDir: project }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/zip");
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(Number(response.headers.get("content-length"))).toBe(bytes.length);
    expect(zipFiles(bytes).get("assets/index.html")!.toString()).toContain(
      "portable-site-build",
    );
    const rejected = await request("/api/site/build", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectDir: project,
        env: { CLOUDFLARE_API_TOKEN: "SENTINEL_REJECTED_TOKEN" },
      }),
    });
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).not.toContain("SENTINEL_");
  });
}
