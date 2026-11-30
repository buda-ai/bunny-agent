# Wait for npm dependencies before building Docker images

Date: 2026-11-30
Author: AI Assistant
AI Agent: Codex

## Request

Fix the Docker image build failing with `ETARGET` for
`@bunny-agent/daemon@0.10.3-beta5`.

## Cause

The npm release workflow completed at 02:08 UTC, but the public registry records
the runner CLI publication at 02:12:10 UTC and the daemon publication at
02:12:18 UTC. The Docker build attempted installation at 02:09 UTC, before
the required versions were publicly available.

## Changes

- Set up Node.js 24 for an npm availability check before Docker authentication
  and platform setup.
- Wait for both `@bunny-agent/runner-cli` and `@bunny-agent/daemon` at the exact
  version selected for the image.
- Query the public npm registry with fresh metadata, retry up to 60 times with
  a 10-second delay, and fail with the missing package versions if the wait is
  exhausted. The step also has a 15-minute timeout.

## Files affected

- `.github/workflows/publish-docker.yml`
- `docs/changelog/2026-11-30-docker-npm-publication-race.md`

## Breaking changes

None.

## Verification

- `actionlint` 1.7.12 passed for the changed workflow.
- The workflow YAML parsed successfully and its embedded script passed `bash -n`.
- Executed the exact workflow script with the real npm CLI against a local HTTP
  registry fixture. All five scenarios passed: both packages already available,
  a delayed daemon, a delayed runner CLI, a permanently missing daemon, and a
  mismatched version. Missing or mismatched versions failed after 60 attempts;
  delayed versions succeeded only after both exact versions became available.
- Ran the exact script against the public npm registry for `0.10.3-beta5`;
  both packages passed immediately.
- Executed the Dockerfile's original npm installation layer in a disposable
  `node:24-slim` container on Linux amd64. Both packages installed at
  `0.10.3-beta5`, both executable bundles existed, and the runner CLI's `--help`
  command succeeded.
- No TypeScript source changed, so package typechecking does not apply to this
  workflow-only fix.
- The local container check covered dependency installation and CLI startup;
  it did not build or publish the full multi-platform image.

## Release recovery

- Re-ran the original failed GitHub Actions job after the exact npm packages
  became publicly available. Attempt 2 completed successfully:
  https://github.com/buda-ai/bunny-agent/actions/runs/46339017541/job/141609237158
- Independently verified the Docker Hub tag `vikadata/bunny-agent:0.10.3-beta5`.
  It was published at 03:28:15 UTC with both `linux/amd64` and `linux/arm64`.
  The manifest digest is
  `sha256:39a1e4acffd93d8a403e56d3a25289c5de64c1b2271f40fa8ed941e6ccaa0db2`.
- This recovery ran the existing tagged workflow. It confirms the release is
  unblocked; the new availability check is covered by the local scenarios above.
