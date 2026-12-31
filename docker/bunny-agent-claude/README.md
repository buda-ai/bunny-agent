# Bunny Agent Claude Image

Docker image with **Claude Agent SDK** and `@bunny-agent/runner-cli` for Daytona, E2B, and Sandock.

Bundle everything needed to run a Claude agent (Claude Agent SDK + runner-cli + templates) into an image/template for faster, consistent sandbox startup.

> Note: this is a build/deploy project (`"private": true`) and is not published to npm. Use it inside this repo.

## Quick start

```bash
# Install deps (once)
pnpm install

# Show all commands
make help
```

### Docker image (generic)

Build with the `bunny-agent` CLI (`--name` is the full image name):

```bash
# Build
bunny-agent image build --name vikadata/bunny-agent --tag 0.1.0

# Build with template
bunny-agent image build --name vikadata/bunny-agent-seo --tag 0.1.0 --template ../../templates/seo-agent

# Build + push
bunny-agent image build --name vikadata/bunny-agent-seo --tag 0.1.0 --template ../../templates/seo-agent --push
```

Or with make:

```bash
make image                        # build vikadata/bunny-agent:0.1.0
make image-push                   # build + push (docker login first)
```

### Daytona

```bash
make daytona
make daytona TEMPLATE=researcher
```

Requires: `DAYTONA_API_KEY` in `.env`.

Daytona builds the snapshot from the published `vikadata/bunny-agent` image and the files of the template, so this needs neither Docker nor the `daytona` CLI. To start from your own image, push it to a registry and add `DAYTONA_BASE_IMAGE=<image>`.

On Daytona v2 a snapshot is called an image, and its name has no `/` or `:`. `make daytona` and `DaytonaSandbox` replace them with `-`, so you can keep names like `vikadata/bunny-agent:0.1.0`. Snapshots that you made on Daytona v0 have to be built again.

### E2B

```bash
make e2b
make e2b TEMPLATE=researcher CPU=4 MEMORY=8
```

Requires: `E2B_API_KEY` in `.env`.

### Local build (no push)

```bash
make build
make build TEMPLATE=coder
```

Uses `IMAGE_NAME` / `IMAGE_TAG` from `.env` or defaults (see `make help`).

### Build from local monorepo (no npm publish)

Use when you changed `runner-claude` or `runner-cli` and want an image with your code without publishing to npm. Build context = repo root; uses `Dockerfile.local`.

```bash
cd docker/bunny-agent-claude
make image-local              # build vikadata/bunny-agent:0.1.0 (or IMAGE_TAG from .env)
make image-local IMAGE_TAG=local
make image-local-push          # build + push (docker login first)
```

Or from repo root:

```bash
docker build -f docker/bunny-agent-claude/Dockerfile.local -t vikadata/bunny-agent:local .
```

## Setup

1. Copy `.env.example` to `.env`.
2. Set keys: `DAYTONA_API_KEY`, `E2B_API_KEY`.

## Runtime options

- `START_CDP_ON_INIT`: controls whether the entrypoint starts `start-cdp`. Defaults to `1`; set to `0` to skip CDP startup.

## Make targets

| Target               | Description                                      |
|----------------------|--------------------------------------------------|
| `make help`          | Show all options                                 |
| `make image`         | Build image (npm packages)                       |
| `make image-local`   | Build from local monorepo (Dockerfile.local)      |
| `make image-local-push` | Build image-local + push to Docker Hub        |
| `make image-push`    | Build image + push to Docker Hub                  |
| `make build`         | Build local image                                |
| `make daytona`   | Build the snapshot on Daytona  |
| `make e2b`       | Deploy to E2B                  |
| `make clean`     | Remove local image             |

## pnpm scripts

| Script            | Description              |
|-------------------|--------------------------|
| `pnpm run image`  | Build Docker image (tsx) |
| `pnpm run daytona`| Daytona snapshot (tsx)   |
| `pnpm run e2b`     | E2B template (tsx)       |

## Image naming

`--name` is the full Docker image name, matching `docker build -t` convention. No magic concatenation — what you pass is what you get.

Examples:
- `--name vikadata/bunny-agent` → `vikadata/bunny-agent:tag`
- `--name vikadata/bunny-agent-seo` → `vikadata/bunny-agent-seo:tag`

## Templates

Include a template (e.g. researcher, coder) in the image:

```bash
make build TEMPLATE=researcher
make daytona TEMPLATE=researcher
make e2b TEMPLATE=coder
```

Templates live under `../../templates/`; `generate-dockerfile.sh` copies `.claude/` and `CLAUDE.md` into the image.

**Skills:** The image entrypoint links `/skills` to `~/.claude/skills/from-slash-skills` so user-installed skills in `/skills` are visible to Claude. See [runner-cli docs: Skills](../../apps/runner-cli/docs/SKILLS.md).

## Use in SDK

**Sandock**

```typescript
import { SandockSandbox } from "@bunny-agent/sandbox-sandock";

const sandbox = new SandockSandbox({
  image: "vikadata/bunny-agent:0.1.0",
  // with template: "vikadata/bunny-agent-researcher:0.1.0"
  // ...
});
```

**Daytona**

```typescript
import { DaytonaSandbox } from "@bunny-agent/sandbox-daytona";

const sandbox = new DaytonaSandbox({
  snapshot: "bunny-agent-claude:0.1.0",
  // ...
});
```

**E2B**

```typescript
import { E2BSandbox } from "@bunny-agent/sandbox-e2b";

const sandbox = new E2BSandbox({
  template: "bunny-agent-claude",
  // ...
});
```
