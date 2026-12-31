# @bunny-agent/sandbox-daytona

Daytona sandbox adapter for Bunny Agent.

Run Bunny Agent inside a Daytona sandbox, with optional volume persistence and snapshot-based fast boot. The adapter uses Daytona v2.

## Install

```bash
npm install @bunny-agent/sandbox-daytona @bunny-agent/manager
```

## Quickstart

Prereqs:
- Node.js 22.15+
- `DAYTONA_API_KEY` from the [Daytona dashboard](https://app.daytona.com/dashboard/keys)
- `ANTHROPIC_API_KEY` (or your runner credentials)

```ts
import { BunnyAgent } from "@bunny-agent/manager";
import { DaytonaSandbox } from "@bunny-agent/sandbox-daytona";

const sandbox = new DaytonaSandbox({
  apiKey: process.env.DAYTONA_API_KEY,
  name: "my-bunny-agent-sandbox", // enables reuse by name
  volumeName: "my-bunny-agent-volume", // optional persistence
  workdir: "/workspace",
  env: {
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY!,
  },
  // Optional: use a prebuilt snapshot so the sandbox already has dependencies.
  // Build it with `make daytona` in docker/bunny-agent-claude.
  // snapshot: "vikadata/bunny-agent:0.1.0",
});

const agent = new BunnyAgent({
  sandbox,
  runner: {
    runnerType: "claude",
    model: "claude-sonnet-4-20250514",
    outputFormat: "stream",
  },
  env: {
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY!,
  },
});

const stream = await agent.stream({
  messages: [{ role: "user", content: "Create a hello world program" }],
  workspace: { path: "/workspace" },
});

// Consume the AI SDK UI stream
const reader = stream.getReader();
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  process.stdout.write(value);
}

await agent.destroy();
```

## Notes

- If you set `name`, the adapter will try to reuse an existing sandbox with that name, and starts it if it is stopped.
- If you set `volumeName`, the adapter creates/attaches a persistent volume. If your organization has no disk volumes, it creates a bucket volume. That type cannot append to, rename or link files, so Git does not work in it.
- The adapter installs `@bunny-agent/runner-cli@latest` inside the sandbox `workdir` on first attach (unless you provide `snapshot`).
- If you set `snapshot`, `getRunnerCommand()` uses `bunny-agent run` from the snapshot; otherwise it uses `${workdir}/node_modules/.bin/bunny-agent-runner`.
- `timeout` is the time a sandbox may take to start (default: 300 seconds), including the wait when Daytona has no free capacity. After that, `attach()` fails. A new sandbox is then deleted, and an existing one stays stopped with its files.

### Lifetime

| `autoDeleteInterval` | After `autoStopInterval` minutes without activity (default: 15) | One day after the last start or attach |
|---|---|---|
| `0` (default) | Deleted | Deleted |
| `-1` | Stopped. The next `attach()` starts it again | Stopped |
| `60` | Keeps running, and is deleted 60 minutes later | Stopped |

One day is the longest lifetime that Daytona allows, also for a sandbox that is in use. `autoStopInterval: 0` leaves only this limit.

## Moving from Daytona v0

- **Snapshots:** build yours again with `make daytona` in `docker/bunny-agent-claude`. You can keep the name. Daytona copies v0 snapshots to v2 as images, but these could not be started yet in December 2026.
- **Sandboxes and volumes** stay on v0. The adapter creates new ones on v2.
- **API URL:** the `apiUrl` option and `DAYTONA_API_URL` are gone, because Daytona v2 runs only in Daytona Cloud. For a self-hosted Daytona, stay on Bunny Agent v0.10.3-beta7 or older, which uses the Daytona SDK 0.x.

## License

Apache-2.0
