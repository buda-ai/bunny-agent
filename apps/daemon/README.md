# @bunny-agent/daemon

Unified API gateway for sandbox containers. Runs **inside** the [sandock](~/Documents/kapps/apps/sandock) Next.js app — either embedded as a Next.js route handler (local/dev mode) or as a standalone process inside a sandbox container (production).

---

## Where this runs

```
~/Documents/kapps/apps/buda/        ← buda.im Next.js app
    app/api/daemon/[...path]/
        route.ts                    ← embeds @bunny-agent/daemon via createNextHandler()
                                       (local dev mode, no extra process)

sandbox container                   ← production
    bunny-agent-daemon :3080          ← standalone process
    (accessed via sandock.ai proxy)
```

The same `@bunny-agent/daemon` package works in both modes — Next.js embed for local development, standalone HTTP server for production containers.

### Bunny Agent container image (`vikadata/bunny-agent`)

The Dockerfiles under `docker/bunny-agent-claude/` (`Dockerfile`, `Dockerfile.local`, `Dockerfile.template`) install `@bunny-agent/daemon` and start **`bunny-agent-daemon`** in the background when the container starts (alongside the existing CDP / `bunny-agent` CLI setup). The HTTP API listens on **`0.0.0.0:3080`** by default (`EXPOSE 3080`). Override with `BUNNY_AGENT_DAEMON_HOST`, `BUNNY_AGENT_DAEMON_PORT`, and `BUNNY_AGENT_ROOT` if needed.

### Runner environment

`POST /api/coding/run` starts the runner with the daemon process **`process.env`**. Configure API keys and runner settings on the daemon (or container image env), not via per-request HTTP headers from `@bunny-agent/manager`.

---

## Architecture

### 1. Big Picture — How Buda talks to a sandbox

```
  buda.im
     │
     │  HTTPS
     ▼
  sandock.ai
  /api/v1/sandbox/http/proxy/{sandbox-id}/3080/
     │
     │  HTTP (proxied)
     ▼
┌─────────────────────────────────────────────────────┐
│           sandbox container                         │
│                                                     │
│   ┌────────────────────────────────────┐            │
│   │       bunny-agent-daemon :3080       │            │
│   │       (unified API gateway)        │            │
│   └────────────────────────────────────┘            │
│                                                     │
│   chromium :9223 (internal) --remote-allow-origins=*│
│   nginx :9222 → :9223  (rewrites Host: localhost)   │
└─────────────────────────────────────────────────────┘
```

External callers only ever see **one port: 3080**. Everything else is internal.

---

### 2. Inside the daemon — request routing

```
incoming HTTP request
        │
        ▼
┌───────────────────────────────────────────────────────┐
│                  bunny-agent-daemon                     │
│                                                       │
│  POST /api/coding/run  ──────────────────────────┐ │
│  POST /api/coding/acp  ────────────────────────┐ │ │
│                                                   │ │ │
│  GET|POST /api/fs/*   ──────────────────────────┐│ │ │
│  GET|POST /api/git/*  ──────────────────────┐   ││ │ │
│  GET|POST /api/volumes/*  ──────────────┐   │   ││ │ │
│  GET /healthz  ─────────────────────┐   │   │   ││ │ │
│                                     │   │   │   ││ │ │
│                                     ▼   ▼   ▼   ││ │ │
│                               ┌─────────────┐   ││ │ │
│                               │ DaemonRouter│   ││ │ │
│                               │ (core logic)│   ││ │ │
│                               └──────┬──────┘   ││ │ │
│                                      │          ││ │ │
│              ┌───────────────────────┤          ││ │ │
│              ▼                       ▼          ▼│ │ │
│         node:fs/promises    isomorphic-git   SSE │ │ │
│         (file ops)              (git ops) (server-ai-sdk)
│                                                   │ │ │
│                                     ACP JSON-RPC ◄┘ │ │
│                                     (server-acp) ◄──┘ │
│                                          │            │
│                                          ▼            │
│                                    @bunny-agent/       │
│                                    runner-harness ◄────┘
│                                    claude/pi/          │
│                                    gemini/codex        │
└───────────────────────────────────────────────────────┘
```

`/api/coding/run` (server-ai-sdk) and `/api/coding/acp` (server-acp) are two
independent wire protocols over the same runner dispatch — see
[`docs/runner-maturity.md`](../../docs/runner-maturity.md#output-protocols) for
the full protocol comparison.

---

### 3. Package dependency graph

```
packages/
│
├── runner-claude   ──┐
├── runner-codex    ──┤
├── runner-gemini   ──┼──► runner-core ◄──┬── apps/runner-cli
├── runner-pi       ──┤                   │
└── runner-opencode ──┘                   └── apps/bunny-agent-daemon
```

`runner-core` is the shared dispatch layer — no I/O, no stdout, just `createRunner() → AsyncIterable<string>`.

---

### 4. Deployment modes

```
┌──────────────────────────────────────────────────────────────────┐
│  Mode A: Standalone process (container / local)                  │
│                                                                  │
│  entrypoint.sh                                                   │
│  ├── chromium :9223 (internal) --remote-allow-origins=* &        │
│  ├── nginx :9222 → :9223 (rewrites Host: localhost) &            │
│  └── bunny-agent-daemon          ← node process, listens :3080     │
│                                                                  │
│  caller: curl / Buda SDK / any HTTP client                       │
│  → http://sandbox:3080/api/fs/read?path=file.txt                 │
└──────────────────────────────────────────────────────────────────┘

┌──────────────────────────────────────────────────────────────────┐
│  Mode B: Embedded in Next.js (local dev / sandock-cli)           │
│                                                                  │
│  app/api/daemon/[...path]/route.ts                               │
│  └── createNextHandler({ root: process.cwd() })                  │
│                                                                  │
│  No extra process. DaemonRouter runs inside Next.js.             │
│  caller: browser / fetch                                         │
│  → /api/daemon/fs/read?path=file.txt                             │
└──────────────────────────────────────────────────────────────────┘

┌──────────────────────────────────────────────────────────────────┐
│  Mode C: runner-cli (local terminal, no daemon needed)           │
│                                                                  │
│  bunny-agent run --runner claude -- "Build a REST API"             │
│  └── stdout: AI SDK UI NDJSON stream, one-shot                   │
│                                                                  │
│  bunny-agent acp --runner claude                                   │
│  └── stdio: long-lived ACP agent (JSON-RPC), for editors that     │
│      spawn agent binaries directly — Zed, JetBrains, ...          │
│                                                                  │
│  Runs directly on local filesystem. No HTTP server.              │
└──────────────────────────────────────────────────────────────────┘
```

---

### 5. Internal code structure

```
apps/bunny-agent-daemon/
├── src/
│   ├── cli.ts          entry point — reads env, starts http.Server
│   ├── server.ts       createDaemon() — http.Server wrapping DaemonRouter
│   ├── router.ts       DaemonRouter — framework-agnostic route table
│   ├── nextjs.ts       createNextHandler() — Next.js adapter
│   ├── utils.ts        path safety, ApiEnvelope helpers
│   └── routes/
│       ├── health.ts   GET /healthz
│       ├── fs.ts       GET|POST /api/fs/*
│       ├── volumes.ts  GET|POST /api/volumes/*
│       └── git.ts      POST /api/git/*  (isomorphic-git)
└── src/__tests__/
    └── daemon.test.ts  13 integration tests (no mocks, real fs + git)
```

`POST /api/coding/run` and `POST /api/coding/acp` aren't defined in
`src/routes/` — `server.ts`/`nextjs.ts` mount them directly from
`@bunny-agent/server-ai-sdk` and `@bunny-agent/server-acp`, the packages that
own the AI SDK and ACP wire protocols respectively (both dispatch through
`runner-harness`, same as everything else here).

---

## Usage

### Option A: runner-cli (local terminal)

```bash
cd templates/coder
npx bunny-agent run -- "Build a REST API"
npx bunny-agent run --runner pi -- "Analyze this dataset"
npx bunny-agent run --runner gemini --model gemini-2.0-flash -- "Review my code"
npx bunny-agent run --resume <session-id> -- "Continue"
```

Output: raw AI SDK UI NDJSON stream to stdout.

### Option B: daemon standalone (container)

```bash
# see docs/entrypoint.example.sh for the full script
#
# Chromium runs on internal port 9223 with --remote-allow-origins=* so
# the WebSocket origin check passes. nginx proxies 0.0.0.0:9222 → 9223
# and rewrites the Host header to "localhost" to satisfy Chromium's
# DNS-rebinding security check. Without this rewrite, external clients
# (Host: container-ip:9222) are rejected even when the port is open.
chromium --headless --no-sandbox \
  --user-data-dir=/tmp/bunny-agent-chromium \
  --disk-cache-dir=/tmp/bunny-agent-chromium-cache \
  --disk-cache-size=104857600 \
  --media-cache-size=104857600 \
  --remote-debugging-port=9223 \
  --remote-allow-origins=* &
nginx  # proxies :9222 → :9223 with Host rewrite
exec bunny-agent-daemon
```

The CDP browser uses an ephemeral profile under `/tmp` so browser state does not
accumulate in `~/.config/chromium`. Disk and media caches are each capped at
100 MiB.

```bash
# Run an agent — SSE stream
curl -N -X POST http://localhost:3080/api/coding/run \
  -H 'Content-Type: application/json' \
  -d '{"runner":"claude","userInput":"List files in /workspace"}'

# File ops
curl -X POST http://localhost:3080/api/fs/write \
  -H 'Content-Type: application/json' \
  -d '{"path":"hello.txt","content":"hello world"}'

curl "http://localhost:3080/api/fs/read?path=hello.txt"

# Git
curl -X POST http://localhost:3080/api/git/clone \
  -H 'Content-Type: application/json' \
  -d '{"repo_parent":".","url":"https://github.com/user/repo","depth":1}'
```

### Option C: embed in Next.js

```ts
// app/api/daemon/[...path]/route.ts
import { createNextHandler } from "@bunny-agent/daemon/nextjs";

const handler = createNextHandler({ root: process.cwd() });
export const GET = handler;
export const POST = handler;
```

Covers `/api/fs/*`, `/api/git/*`, `/api/volumes/*` at `/api/daemon/*`. No extra process.

### Option D: just run an agent directly (no daemon needed)

If you only need to run an agent — no file API, no HTTP server — use `runner-core` directly:

```ts
import { createRunner } from "@bunny-agent/runner-core";

const stream = createRunner({
  runner: "claude",           // or "pi", "gemini", "codex", "opencode"
  model: "claude-sonnet-4-20250514",
  userInput: "Build a REST API",
  cwd: "/workspace",
  env: process.env as Record<string, string>,
});

// Collect all chunks into a full response
const chunks: string[] = [];
for await (const chunk of stream) {
  chunks.push(chunk);
}
const fullResponse = chunks.join("");

// Or parse each NDJSON line as it arrives
for await (const chunk of stream) {
  for (const line of chunk.split("\n").filter(Boolean)) {
    const msg = JSON.parse(line);
    console.log(msg);
  }
}
```

`runner-core` is the shared core used by both `runner-cli` and `bunny-agent-daemon`. Use it directly when you don't need the HTTP gateway.

---

## API Reference

All JSON responses: `{ "ok": true, "data": {}, "error": null }`

### Agent `/api/coding/*`

#### `POST /api/coding/run`

Run an agent and stream the output as SSE (AI SDK UI NDJSON format).

Request body:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `userInput` | string | required | The task / prompt |
| `runner` | string | `"claude"` | `claude` · `codex` · `gemini` · `pi` · `opencode` |
| `model` | string | `"claude-sonnet-4-20250514"` | Model name for the runner |
| `cwd` | string | `BUNNY_AGENT_ROOT` | Working directory inside the sandbox |
| `systemPrompt` | string | — | Override system prompt |
| `maxTurns` | number | — | Max agent turns |
| `allowedTools` | string[] | — | Restrict which tools the agent can use |
| `resume` | string | — | Session ID to resume |
| `skillPaths` | string[] | — | Extra skill paths (pi runner) |

Example:

```bash
# Stream with curl (-N disables buffering)
curl -N -X POST http://localhost:3080/api/coding/run \
  -H 'Content-Type: application/json' \
  -d '{
    "runner": "claude",
    "userInput": "List all TypeScript files and summarize what each does",
    "cwd": "/workspace/myproject"
  }'

# Use pi runner with a different model
curl -N -X POST http://localhost:3080/api/coding/run \
  -H 'Content-Type: application/json' \
  -d '{
    "runner": "pi",
    "model": "gemini-2.0-flash",
    "userInput": "Refactor this codebase to use async/await"
  }'
```

Response: `application/x-ndjson` chunked stream — each line is an AI SDK UI message, compatible with Vercel AI SDK `useChat` / `streamText`.

#### `POST /api/coding/acp`

Serves the same runners as an [Agent Client Protocol](https://agentclientprotocol.com)
agent over Streamable HTTP, for ACP clients (Zed, JetBrains, and the
Neovim/Emacs/VS Code plugins) instead of AI SDK UI clients. Backed by
`@bunny-agent/server-acp`; the request/response bodies are ACP JSON-RPC 2.0
messages, not the `RunRequest` shape used by `/api/coding/run`.

```bash
curl -N -X POST http://localhost:3080/api/coding/acp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}'
```

`session/new` has no runner/model field in the ACP spec, so select one through
the `_meta` extension, namespaced under `"bunny-agent"`:

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "session/new",
  "params": {
    "cwd": "/workspace",
    "mcpServers": [],
    "_meta": { "bunny-agent": { "runner": "pi", "model": "gemini-2.0-flash" } }
  }
}
```

Omitted or malformed `_meta` falls back to the daemon's configured default
runner/model. See
[`docs/runner-maturity.md`](../../docs/runner-maturity.md#output-protocols)
for the full protocol comparison, and
[`apps/runner-cli/README.md`](../runner-cli/README.md#bunny-agent-acp) for
`bunny-agent acp`, the stdio equivalent used when an editor spawns the agent
as a subprocess instead of talking HTTP.

### Filesystem `/api/fs/*`

| Method | Path | Params |
|--------|------|--------|
| GET | `/api/fs/list` | `?path=src&volume=vol-001` |
| GET | `/api/fs/read` | `?path=file.txt` |
| GET | `/api/fs/stat` | `?path=file.txt` |
| GET | `/api/fs/exists` | `?path=file.txt` |
| GET | `/api/fs/find` | `?pattern=todo&limit=100` |
| POST | `/api/fs/write` | `{"path":"a.txt","content":"hello"}` |
| POST | `/api/fs/append` | `{"path":"log.txt","content":"line\n"}` |
| POST | `/api/fs/mkdir` | `{"path":"a/b/c"}` |
| POST | `/api/fs/remove` | `{"path":"tmp","recursive":true}` |
| POST | `/api/fs/move` | `{"from":"a.txt","to":"b.txt"}` |
| POST | `/api/fs/copy` | `{"from":"a.txt","to":"b.txt"}` |
| POST | `/api/fs/upload` | `multipart/form-data` — see below |
| PUT | `/api/fs/write-stream` | `?path=file.bin&max_bytes=536870912` — raw streamed body |

#### `PUT /api/fs/write-stream`

Upload a single large file by streaming the raw request body directly to disk.
The daemon writes to a temporary `.part` file and renames it only after the
stream completes, so the full upload is never buffered in memory.

Query parameters:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `path` | string | Yes | Target file path under the daemon root or volume |
| `volume` | string | No | Volume name for multi-tenant isolation |
| `create_dirs` | string | No | Create parent dirs (default: `"true"`) |
| `max_bytes` | number | No | Per-request size limit, capped at 512 MiB |

Example:

```bash
curl -X PUT "http://localhost:3080/api/fs/write-stream?path=uploads/video.mp4" \
  --data-binary @video.mp4

curl -X PUT "http://localhost:3080/api/fs/write-stream?path=docs/archive.zip&volume=vol-001" \
  --data-binary @archive.zip
```

Response:

```json
{
  "ok": true,
  "data": {
    "path": "/workspace/uploads/video.mp4",
    "size": 314572800
  },
  "error": null
}
```

#### `POST /api/fs/upload`

Upload one or more files via `multipart/form-data`.

Form fields:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `path` | string | No | Target directory (default: `.`) |
| `volume` | string | No | Volume name for multi-tenant isolation |
| `create_dirs` | string | No | Create parent dirs (default: `"true"`) |
| `file` | file | Yes | One or more files to upload |

Example:

```bash
# Upload a single file
curl -X POST http://localhost:3080/api/fs/upload \
  -F "path=uploads" \
  -F "file=@local-file.txt"

# Upload multiple files
curl -X POST http://localhost:3080/api/fs/upload \
  -F "path=data" \
  -F "file=@report.csv" \
  -F "file=@image.png"

# Upload to a specific volume
curl -X POST http://localhost:3080/api/fs/upload \
  -F "path=docs" \
  -F "volume=vol-001" \
  -F "file=@readme.md"
```

Response:

```json
{
  "ok": true,
  "data": {
    "files": [
      { "fieldname": "file", "filename": "report.csv", "path": "/workspace/data/report.csv", "size": 1234 }
    ]
  },
  "error": null
}
```

All fs endpoints accept optional `volume` for multi-tenant isolation.

### Git `/api/git/*`

| Method | Path | Body |
|--------|------|------|
| POST | `/api/git/status` | `{"repo":"myrepo"}` |
| POST | `/api/git/exec` | `{"repo":"myrepo","args":["log","--oneline"]}` |
| POST | `/api/git/clone` | `{"repo_parent":".","url":"https://...","depth":1}` |
| POST | `/api/git/init` | `{"repo":"myrepo","initial_branch":"main"}` |

Git endpoints are implemented with `isomorphic-git` and return the shared
`GitCommandResult` envelope exported from `@bunny-agent/daemon/shared/git-types`.
`/api/git/exec` supports common allowlisted subcommands and returns a nonzero
command result for flag combinations that cannot be represented through
`isomorphic-git`.

### Volumes `/api/volumes/*`

| Method | Path | Body |
|--------|------|------|
| GET | `/api/volumes/list` | |
| POST | `/api/volumes/ensure` | `{"volume":"vol-001"}` |
| POST | `/api/volumes/remove` | `{"volume":"vol-001"}` |

### Health

```
GET /healthz
```

The existing `{ ok, data, error }` response includes readiness and capabilities
in one request. `data.status`, `data.root`, `data.volumesRoot`, and
`data.capabilities.searchContracts` remain unchanged. New fields are:

```json
{
  "data": {
    "capabilities": {
      "codingControl": { "version": 1, "supportedPiSteer": true }
    }
  }
}
```

Clients can retain the health response and reuse its capability declarations
instead of making separate search and control capability requests. Run-specific
readiness and receipts still require `/api/coding/control` status requests.

`codingControl` checks the same durable control journal used by coding runs and
`/api/coding/control`. Journal initialization is shared and runs once, including
concurrent health and legacy capability requests. A journal initialization failure
reports `supportedPiSteer: false` while health remains HTTP 200; it never starts a
runner or calls a model. The legacy control `capabilities` operation remains
available for older clients.

---

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `BUNNY_AGENT_DAEMON_PORT` | `3080` | Listen port |
| `BUNNY_AGENT_ROOT` | `./.bunny-agent-daemon` (under cwd) | Daemon filesystem root; Docker images set e.g. `/workspace` |
| `ANTHROPIC_API_KEY` | — | For claude runner |
| `GEMINI_API_KEY` | — | For gemini / pi runner |
| `OPENAI_API_KEY` | — | For codex runner |

---

## Development

### Credential-free site builds

An isolated Bunny Agent daemon can build a portable site artifact without
receiving Cloudflare account credentials:

```sh
curl --fail-with-body -X POST http://localhost:3080/api/site/build \
  -H 'Content-Type: application/json' \
  -d '{"projectDir":"/agent/example.app"}' \
  -o example-build.zip
```

The request accepts **only** `projectDir`. It must resolve inside the daemon's
root or a mounted agent/space drive. The response is `application/zip`, with a
bounded `Content-Length` (at most 32 MiB). The ZIP contains `manifest.json`,
`modules/` and optional `assets/`. Check `/healthz` before invoking it:

```json
{
  "siteBuild": {
    "version": 1,
    "artifactFormat": "buda-site-zip-v1",
    "maxArchiveBytes": 33554432
  }
}
```

This object is under `data.capabilities`. A missing or incompatible capability
requires an image upgrade; callers must not fall back to passing credentials to
the legacy deploy endpoint.

Prebuild framework output in the sandbox or use a supported Wrangler custom
build command. Wrangler must be installed in the project or on the sandbox PATH.
The build runs `wrangler deploy --dry-run --outdir --metafile`; it does not
contact Cloudflare to deploy. Resource bindings, custom module rules and
unsupported configuration fail before an artifact is returned.

The trusted Buda backend fetches the ZIP through the authenticated Sandock proxy,
validates its paths, sizes, modules and metadata, and selects the authorized
deployment target. Only the backend holds the Cloudflare API token and installs
application runtime secrets. No credentials or runtime secret map belong in
the build request or sandbox environment.

The daemon itself must run inside an isolated sandbox: environment scrubbing
alone does not isolate a same-user process from host files or `/proc`. Local
host callers need a separate container or equivalent OS boundary. The exported
`@bunny-agent/daemon/site-build` helper can be used inside such a builder image.

### Run locally

```bash
cd apps/bunny-agent-daemon
pnpm install && pnpm build

BUNNY_AGENT_ROOT=/tmp/test bunny-agent-daemon
curl http://localhost:3080/healthz

pnpm test   # 13 integration tests
```
