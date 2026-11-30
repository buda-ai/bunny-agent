import { spawn } from "node:child_process";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AppState } from "../utils.js";
import { AppError, resolveVolumeRoot } from "../utils.js";
import { SITE_BUILD_SCRIPT } from "./site-build-script.js";

export const SITE_BUILD_MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
export const SITE_BUILD_CAPABILITY = Object.freeze({
  version: 1,
  artifactFormat: "buda-site-zip-v1",
  maxArchiveBytes: SITE_BUILD_MAX_ARCHIVE_BYTES,
});

const MAX_REQUEST_BYTES = 8192;
const BUILD_TIMEOUT_MS = 300_000;
const BUILD_FAILURE =
  "Site build failed. Check built app output, supported Wrangler configuration and the sandbox's Wrangler installation.";

/** The build route accepts no account identity, upload target or environment. */
export async function readSiteBuildRequest(
  body: AsyncIterable<Uint8Array | string>,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    const bytes = Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > MAX_REQUEST_BYTES) {
      throw new AppError(413, "Site build request exceeds its size limit.");
    }
    chunks.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new AppError(400, "Site build request must be valid JSON.");
  }
}

const within = (root: string, candidate: string): boolean =>
  candidate === root || candidate.startsWith(`${root}${path.sep}`);

async function resolveProject(
  state: AppState,
  input: unknown,
): Promise<string> {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length !== 1 ||
    !("projectDir" in input) ||
    typeof input.projectDir !== "string" ||
    input.projectDir.length > 4096 ||
    input.projectDir.includes("\0") ||
    !path.isAbsolute(input.projectDir)
  ) {
    throw new AppError(400, "Site build accepts only an absolute projectDir.");
  }
  try {
    const project = await realpath(input.projectDir);
    const roots = await Promise.allSettled(
      [
        state.root,
        resolveVolumeRoot(state, "agent"),
        resolveVolumeRoot(state, "space"),
      ].map((root) => realpath(root)),
    );
    if (
      !roots.some(
        (root) => root.status === "fulfilled" && within(root.value, project),
      ) ||
      !(await stat(project)).isDirectory()
    ) {
      throw new Error("outside-root");
    }
    return project;
  } catch {
    throw new AppError(
      400,
      "Site build project must be a directory inside a mounted drive.",
    );
  }
}

/**
 * Must run in an isolated sandbox. The only output is a bounded portable ZIP;
 * all Cloudflare authorization and artifact policy remain in the host backend.
 */
export async function buildSiteArchive(
  state: AppState,
  input: unknown,
  signal?: AbortSignal,
): Promise<Buffer> {
  const project = await resolveProject(state, input);
  if (signal?.aborted)
    throw new AppError(499, "Site build request was cancelled.");
  const scratch = await mkdtemp(path.join(os.tmpdir(), "bunny-site-build-"));
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["-e", SITE_BUILD_SCRIPT, project, scratch],
        {
          env: { PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin" },
          stdio: ["ignore", "pipe", "pipe"],
          detached: process.platform !== "win32",
        },
      );
      const chunks: Buffer[] = [];
      let size = 0;
      let failure: AppError | undefined;
      const stop = (error: AppError) => {
        failure ??= error;
        if (child.pid && process.platform !== "win32") {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        } else child.kill("SIGKILL");
      };
      const abort = () =>
        stop(new AppError(499, "Site build request was cancelled."));
      const timer = setTimeout(
        () => stop(new AppError(504, "Site build exceeded its time limit.")),
        BUILD_TIMEOUT_MS,
      );
      signal?.addEventListener("abort", abort, { once: true });
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > SITE_BUILD_MAX_ARCHIVE_BYTES) {
          stop(
            new AppError(413, "Site build artifact exceeds its size limit."),
          );
        } else chunks.push(chunk);
      });
      // Drain diagnostics without reflecting attacker-controlled text or secrets.
      child.stderr.on("data", () => {});
      child.on("error", () => {
        failure ??= new AppError(500, BUILD_FAILURE);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (failure || code !== 0 || size < 22) {
          reject(failure ?? new AppError(422, BUILD_FAILURE));
        } else {
          const archive = Buffer.concat(chunks);
          if (archive.readUInt32LE(0) !== 0x04034b50)
            reject(new AppError(422, BUILD_FAILURE));
          else resolve(archive);
        }
      });
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
