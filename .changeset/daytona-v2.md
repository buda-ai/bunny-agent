---
"@bunny-agent/sandbox-daytona": minor
---

Run sandboxes on Daytona v2, with `@daytona/sdk` 2.20 or later. New Daytona
accounts can create only GPU sandboxes on v0.

Breaking changes:

- Node.js 22.15 or later is required.
- The `apiUrl` option and `DAYTONA_API_URL` are gone: Daytona v2 runs only in
  Daytona Cloud. Stay on the previous version for a self-hosted Daytona.
- Snapshots have to be built again with `make daytona`. The names stay the same.
  Sandboxes and volumes on v0 are not used any more.
- `timeout` now defaults to 300 seconds and includes the wait for free capacity.
- Daytona ends every sandbox one day after it was last started or attached.
- With a positive `autoDeleteInterval`, the sandbox keeps running until it is
  deleted, because Daytona v2 has no timer for stopped sandboxes.

Also fixed:

- The runner command without a `snapshot`.
- Any error while attaching to a named sandbox was taken for a missing sandbox,
  and the adapter tried to create a new one.
- New sandboxes were left behind when their setup failed.
