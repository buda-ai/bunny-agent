import { createReadStream } from "node:fs";
import * as http from "node:http";
import { pipeline } from "node:stream/promises";
import { URL } from "node:url";
import { createAcpHttpServer } from "@bunny-agent/server-acp";
import { createAiSdkCodingServers } from "@bunny-agent/server-ai-sdk";
import {
  type CodingRunBodyWithEnv,
  prepareCodingRunEnv,
} from "./coding-run-env.js";
import { parseMultipart } from "./multipart.js";
import { DaemonRouter } from "./router.js";
import { fsDownload, fsUpload, fsWriteStream } from "./routes/fs.js";
import { buildSiteArchive, readSiteBuildRequest } from "./routes/site-build.js";
import { AppError, type AppState, fail, guessMimeType } from "./utils.js";

export interface DaemonConfig {
  host: string;
  port: number;
  root: string;
}

export function createDaemon(config: DaemonConfig): http.Server {
  const env = process.env as Record<string, string>;
  const state: AppState = {
    root: config.root,
    volumesRoot: `${config.root}/volumes`,
  };
  // `run` and `control` share one LiveRunRegistry instance so a
  // `/api/coding/control` request always sees the exact run `/api/coding/run`
  // just registered — see PUL-355 (docs/changelog/2026-10-16-pi-live-control-bridge.md).
  const {
    run: aiSdkRunServer,
    control: aiSdkControlServer,
    registry,
  } = createAiSdkCodingServers({
    prepareEnv: (body) =>
      prepareCodingRunEnv(env, body as CodingRunBodyWithEnv),
  });
  const router = new DaemonRouter({
    root: config.root,
    controlRegistry: registry,
  });
  const codingRunServers = [
    aiSdkRunServer,
    aiSdkControlServer,
    createAcpHttpServer({ defaultCwd: config.root, env }),
  ];

  return http.createServer(async (req, res) => {
    try {
      const method = req.method ?? "GET";
      const url = new URL(
        req.url ?? "/",
        `http://${req.headers.host ?? "localhost"}`,
      );
      const pathname = url.pathname;

      // A build returns bytes only. Credentials and deployment targets are not
      // part of this API, and project-controlled logs never enter the response.
      if (method === "POST" && pathname === "/api/site/build") {
        const controller = new AbortController();
        const cancel = () => controller.abort();
        res.once("close", cancel);
        try {
          const input = await readSiteBuildRequest(req);
          const archive = await buildSiteArchive(
            state,
            input,
            controller.signal,
          );
          res.writeHead(200, {
            "Content-Type": "application/zip",
            "Content-Length": archive.length,
            "Cache-Control": "no-store",
          });
          res.end(archive);
        } catch (error) {
          const status = error instanceof AppError ? error.status : 500;
          sendJson(
            res,
            status,
            fail(
              error instanceof AppError ? error.message : "Site build failed.",
            ),
          );
        } finally {
          res.off("close", cancel);
        }
        return;
      }

      // AI SDK run + control are POST-only. ACP Streamable HTTP additionally
      // uses GET for connection/session SSE streams and DELETE to close the
      // connection.
      const codingRunServer = codingRunServers.find(
        (server) => server.mountPath === pathname,
      );
      if (
        codingRunServer &&
        (method === "POST" ||
          (codingRunServer.protocol === "acp" &&
            (method === "GET" || method === "DELETE")))
      ) {
        return codingRunServer.handleNodeHttp(req, res);
      }

      // Raw streamed upload: /api/fs/write-stream?path=...
      if (method === "PUT" && pathname === "/api/fs/write-stream") {
        try {
          const result = await fsWriteStream(state, req, {
            path: url.searchParams.get("path"),
            volume: url.searchParams.get("volume") ?? undefined,
            create_dirs: url.searchParams.get("create_dirs") !== "false",
            max_bytes: parseOptionalNumber(url.searchParams.get("max_bytes")),
          });
          sendJson(res, 200, result);
        } catch (err) {
          const status = err instanceof AppError ? err.status : 500;
          const msg = err instanceof Error ? err.message : String(err);
          sendJson(res, status, fail(msg));
        }
        return;
      }

      // Multipart upload: /api/fs/upload
      if (method === "POST" && pathname === "/api/fs/upload") {
        try {
          const ct = req.headers["content-type"] ?? "";
          if (!ct.includes("multipart/form-data")) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify(fail("content-type must be multipart/form-data")),
            );
            return;
          }
          const raw = await readBodyRaw(req);
          const parts = parseMultipart(ct, raw);
          const result = await fsUpload(state, parts);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
        } catch (err) {
          const status = err instanceof AppError ? err.status : 500;
          const msg = err instanceof Error ? err.message : String(err);
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(fail(msg)));
        }
        return;
      }

      // Binary file download: /api/fs/download?path=... (streamed)
      if (method === "GET" && pathname === "/api/fs/download") {
        try {
          const filePath = url.searchParams.get("path");
          const volume = url.searchParams.get("volume") ?? undefined;
          if (!filePath) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify(fail("path query parameter is required")));
            return;
          }
          const { path: resolvedPath, size } = await fsDownload(state, {
            path: filePath,
            volume,
          });
          const mimeType = guessMimeType(resolvedPath);
          res.writeHead(200, {
            "Content-Type": mimeType,
            "Content-Length": size,
          });
          try {
            await pipeline(createReadStream(resolvedPath), res);
          } catch (streamErr) {
            // Headers already sent; log and destroy so client sees a broken
            // stream instead of a "success" without full bytes.
            console.error("Unhandled request error (stream):", streamErr);
            if (!res.destroyed) res.destroy();
          }
        } catch (err) {
          const status = err instanceof AppError ? err.status : 500;
          const msg = err instanceof Error ? err.message : String(err);
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(fail(msg)));
        }
        return;
      }

      // Standard JSON routes
      let params: Record<string, unknown>;
      if (method === "GET") {
        params = Object.fromEntries(url.searchParams);
      } else {
        const ct = req.headers["content-type"] ?? "";
        if (
          ct.includes("multipart/form-data") ||
          ct.includes("application/x-www-form-urlencoded")
        ) {
          sendJson(
            res,
            400,
            fail(
              `Endpoint ${pathname} expects JSON body (content-type: application/json)`,
            ),
          );
          return;
        }
        params = safeJsonParse(await readBody(req));
      }

      const result = await router.handle(method, pathname, params);
      const status = result?.status ?? 404;
      const body = result?.body ?? fail(`not found: ${method} ${pathname}`);
      sendJson(res, status, body);
    } catch (err) {
      // Top-level safety net: never let the server crash
      if (!res.headersSent) {
        if (err instanceof AppError) {
          sendJson(res, err.status, fail(err.message));
        } else {
          console.error("Unhandled request error:", err);
          const msg = err instanceof Error ? err.message : String(err);
          sendJson(res, 500, fail(`Internal server error: ${msg}`));
        }
      } else {
        console.error("Unhandled request error (headers already sent):", err);
      }
    }
  });
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function parseOptionalNumber(value: string | null): number | undefined {
  return value == null ? undefined : Number(value);
}

/** Safely parse JSON, returning {} on invalid input instead of throwing. */
function safeJsonParse(text: string): Record<string, unknown> {
  const trimmed = (text || "").trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new AppError(400, `Invalid JSON body: ${trimmed.slice(0, 120)}`);
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
    req.on("error", reject);
  });
}

function readBodyRaw(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
