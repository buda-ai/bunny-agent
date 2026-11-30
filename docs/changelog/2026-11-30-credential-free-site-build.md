# Credential-free site build API

Date: 2026-11-30

## Request

Investigate Bunny Agent, Sandock and Buda as one deployment flow. Build app Workers with Wrangler dry run inside the agent sandbox, return a ZIP to the trusted Buda backend, and keep Cloudflare account credentials exclusively in that backend.

## Changes

- Added `POST /api/site/build` to the standalone daemon and Next.js adapter. Its only accepted request field is an absolute `projectDir` within a mounted drive. Account identity, namespace, script name and environment maps are rejected.
- Added `/healthz` capability `siteBuild` version 1 with the portable `buda-site-zip-v1` artifact format and a 32 MiB archive limit.
- Builds use `wrangler deploy --dry-run --outdir --metafile` in a child process with an explicit minimal environment and isolated Wrangler configuration home. Standard output carries only the ZIP; child logs and errors cannot echo credentials through the API.
- Added strict request/output limits, detached subprocess-group cleanup on timeout/abort, and unsupported-resource/configuration rejection. ZIP output includes modules, static assets and a small manifest, without account upload targets.
- Exposed the self-contained build helper as `@bunny-agent/daemon/site-build` for isolated local builders. Legacy deploy/delete endpoints remain compatible, but the new build API never calls them or Cloudflare.

## Trust boundary

This endpoint must execute inside an isolated agent sandbox. An empty child environment alone cannot prevent code running as the daemon's user from reading that host's files or process environment. The sandbox must never contain the platform Cloudflare API token or application runtime secrets. Buda owns ZIP validation, authorization, target selection, runtime secret binding and final Cloudflare API upload.

## Validation

- Ten focused tests passed through the actual standalone HTTP daemon, Next.js adapter and real build subprocess.
- Coverage includes portable ZIP decoding, `--dry-run`, excluded platform/runtime environment values, rejected upload fields, mounted-drive confinement, request limits, cancellation with descendant-process cleanup and sanitized child errors.
- The standalone production bundle and library build completed successfully; scoped daemon typecheck passed. The build tests plus unchanged deploy tests passed together (44 tests).

- Cross-service acceptance passed in an actual Sandock sandbox: Buda's authenticated HTTP deployment API requested this daemon's ZIP build, validated it and uploaded through its own backend to Cloudflare's development dispatch namespace. Worker API/HTML/CSS returned 200; real database history recorded both deploys; removed runtime bindings disappeared on redeploy.
- The build's public probe confirmed no Cloudflare, application-runtime or Sandock credentials. The temporary Worker and sandbox were deleted and each deletion was read back as 404. The test explicitly provisioned the sandbox; package/image rollout and browser UI are separate from this source acceptance.
- Staged production bundle SHA256: `fa1cd97dfd79eb8ccab339da1de4d55e2a34dd3e5fb1674599ee8c99d90739f2`.

## CI cancellation assertion

- Fixed a Node 22 CI race in the cancellation regression. The test required a descendant's PID to disappear immediately after cancellation, but Linux can retain a killed process briefly as a non-running zombie. A 100-run reproduction observed this twice; both retained PIDs were already in state `Z`.
- The test now confirms the real descendant is running before cancellation, then waits within a bounded deadline for it to stop executing. Linux zombie/dead states count as terminated; permission and unexpected process-inspection errors still fail. Temporary-file cleanup and the cancelled-build result remain asserted. Production cancellation behavior is unchanged.
- Verification: the actual cancellation test passed 20 consecutive runs on Node 22.22.0 and 20 on Node 24.22.1. Scoped daemon typecheck, focused build-API tests and Biome passed.
- Independent verification in a clean Node 22 Docker environment passed all 144 daemon tests. The container avoids this workstation's unrelated root-owned `/agent` mount; no filesystem behavior or production code changed.

## CI context-recovery ordering

- Integration testing exposed an existing Pi SDK guard that classified assistant errors as stale using millisecond timestamps. A fast HTTP retry can share its timestamp with the compaction that precedes it, suppressing the terminal overflow event after the one allowed recovery attempt.
- Extended the existing `pi-coding-agent` package patch to compare persisted transcript entry order when both entries are available. Messages before the latest compaction remain suppressed; a response appended afterward is recognized even on the same clock tick. Timestamp fallback remains for messages that cannot be located in the persisted branch.
- Added a deterministic frozen-Date regression with real HTTP and real timers. It reproduced the missing terminal event before the SDK fix and passed afterward, preserving the exact two normal requests, one summarization request, and one compaction limit. All twelve context-recovery cases passed.
- Regenerated the package patch and its lockfile hash with pnpm; retained existing dependency resolutions and omitted unrelated registry metadata refreshes.
- Verification: all 437 runner-pi tests passed with live tiers enabled on Node 24, along with scoped runner-pi typecheck, focused Biome and diff checks.
- Independent clean Node 22 verification passed all 144 daemon tests and 437 runner-pi tests, affected dependency builds and typechecks, and repository lint.
