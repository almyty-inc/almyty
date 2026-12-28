# Builder image topology

Channel builds (an agent's desktop and terminal apps) need compilers, packagers, signing tools, temporary credentials, and outbound access to pinned runtime artifacts. The request API needs none of those. Production should therefore run builds in a dedicated worker image rather than adding the build toolchain to the API image.

## Decision

Use a separate `app-builder` worker image that consumes the existing build queue. Keep the API responsible for validation, authorization, queueing, status, and downloads. The worker owns compilation, signing, upload, and cleanup.

An ephemeral Kubernetes Job per build is the stronger long-term isolation boundary. It can use the same builder image and queue contract, so moving from a long-running worker to per-build Jobs does not require changing the API or artifact model.

## Options

| Topology | Advantages | Costs and risks | Verdict |
|---|---|---|---|
| Toolchains in the API image | One deployment and no new queue consumer | Larger attack surface and image; compilers and signing tools share the request-serving pod; build CPU, memory, and disk compete with API traffic; broad outbound access; harder autoscaling | Development only |
| Dedicated build worker | Independent scaling and resources; no inbound traffic; API remains lean; signing material stays out of API pods; simplest production-ready boundary | One additional image and deployment; worker lifecycle and queue depth need monitoring | Recommended now |
| Kubernetes Job per build | Fresh filesystem and process namespace for every tenant build; hard resource and deadline limits; easy forensic retention or teardown | More scheduler latency and control-plane work; requires a job launcher, completion reconciliation, and stronger retry idempotency | Recommended evolution |

## Runtime flow

```text
browser
  |
  | POST /agents/:agentId/channels/:channelId/builds
  v
API -- validate target, platform, ownership, and readiness
  |
  | enqueue build id only
  v
build queue ---> app-builder worker ---> object storage
                     |                       |
                     | status + metadata     | presigned or API-streamed download
                     v                       v
                  database <-------------- API
```

The queue payload should contain identifiers, not decrypted credentials or customer configuration snapshots. The worker reloads the build, channel, agent, and credential inside the job's organization scope immediately before execution. This keeps the database as the source of truth and prevents secrets from living in Redis.

## Image contents

The API image keeps only the application runtime and production dependencies. The builder image adds:

- Bun for `tui` (terminal app) compilation.
- Node and `npx`, plus the pinned Electron and `electron-builder` dependencies, for desktop artifacts.
- `rcodesign` for macOS signing and notarization.
- `osslsigncode` for Windows signing.
- The terminal client entry point and desktop shell assets referenced by `APP_BUILD_CLIENT_ENTRY` and `APP_BUILD_DESKTOP_SHELL`.

Pin tool versions in the image and publish its digest alongside the API release. Build records should store the builder image digest and tool versions so an artifact can be reproduced and audited later.

## Security boundary

The worker should run as a non-root user with a read-only root filesystem and an ephemeral, size-limited scratch volume. It needs no inbound Service. Give it only the database/queue reads required by the job, write access to the artifact prefix, and narrowly scoped egress for pinned Electron downloads and signing/notarization endpoints.

Signing credentials are decrypted only after the worker claims a build. Write them with mode `0600`, pass passwords through files or stdin rather than arguments, and remove credential files before deleting the scratch directory. Never place certificates, private keys, passwords, or provider keys in queue payloads, build logs, pod environment variables, or Kubernetes Job specs.

Set CPU, memory, ephemeral-storage, wall-clock, output-size, and concurrency limits per build. A failed or timed-out build must still run cleanup and persist a terminal status. Queue retries must be idempotent: a retry may replace the artifact for the same build id, but it must not create another build record or publish a partially signed file.

## Readiness and rollout

`GET /agents/:agentId/channels/:channelId/capabilities` reports the worker fleet's capability, not the API pod's local binaries. Each worker publishes a readiness record every 30 seconds (`build-worker-heartbeat.ts`): per target, whether it can build and, if not, why; per signing kind, whether the tool is there; its host name, the time, and its image when `APP_BUILDER_IMAGE` is set. The records live in one Redis hash (`almyty:app-build:workers`, a field per worker). The API trusts records younger than 90 seconds: a target is buildable when one fresh worker can build it, and with no fresh worker Build stays off with "no build machine is running". A worker removes its record on shutdown.

Roll out in four steps:

1. Build the dedicated image and run the existing queue processor in a separate deployment. Remove build binaries and the processor from the API deployment. (Done: `almyty/app-builder`.)
2. Add worker heartbeats and make the capabilities endpoint read them. Keep the UI refusal when no compatible worker is healthy. (Done.)
3. Add per-target resource classes and autoscale from queue depth and oldest-job age.
4. Introduce an optional Kubernetes Job launcher using the same image and build contract for high-isolation tenants or signing workloads.

## Both modes are supported

The code supports running builds in the API pod or on a dedicated worker, chosen by `APP_BUILD_MODE`:

| `APP_BUILD_MODE` | Who builds | Toolchain it needs | Use |
|---|---|---|---|
| `in-api` (default) | the API pod | bun and rcodesign, already in the API image | single deployments, local development |
| `worker` | the dedicated worker | the full set in `backend/Dockerfile.builder` | the worker deployment |
| `off` | nobody in this process | none | the API pods once a worker exists, so they do not grab jobs they cannot fully run |

In the default `in-api` mode a terminal app and macOS signing build in the API pod. The API image is Alpine (musl), and electron-builder's helpers need glibc, so a desktop build there is refused before it is queued: the page says desktop apps can't be built on this deployment, and the server log says why (musl host, no desktop shell, no electron-builder).

For the full toolchain, deploy `backend/Dockerfile.builder` with `APP_BUILD_MODE=worker` and set `APP_BUILD_MODE=off` on the API pods. The worker consumes the same build queue; the API keeps validation, authorization, queueing, status, and downloads.

## The worker image

`almyty/app-builder`, built from `backend/Dockerfile.builder` by `build-publish.yml` (moving `dev`/`staging`/`prod` tags) and `release.yml` (semver tags), the same tags as `almyty/api`. The build context is `backend/`, with the terminal client and the desktop shell passed as named build contexts so the image carries both from the same commit:

```bash
docker build -f backend/Dockerfile.builder \
  --build-context chat-client-src=packages/chat-cli \
  --build-context desktop-shell-src=packages/desktop-shell \
  -t almyty/app-builder:local backend
```

It runs as uid 1001 on a read-only root filesystem; `/tmp` must be a writable volume (it is `HOME`, the build scratch space, and where electron-builder caches the Electron release and its helpers between builds). Desktop builds download the pinned Electron release and electron-builder's helpers (7-Zip, AppImage and NSIS tools) from GitHub on first use, so the worker needs outbound HTTPS.

The worker is the full backend process with `APP_BUILD_MODE=worker`, so it also consumes the other queues the API consumes and needs the same database, Redis, storage and encryption configuration. Run it with `DB_MIGRATIONS_RUN=false`; the API runs migrations.

What builds from Linux (verified on the arm64 image, 2026-12-28; production nodes are amd64):

| Target | Result |
|---|---|
| macOS, Apple silicon and Intel | zipped `.app` (about 115 MB), electron-builder skips signing off a Mac and the build then ad-hoc signs or signs with the customer's identity through rcodesign |
| Linux x64 and arm64 | `.AppImage` (about 125 MB) |
| Windows x64 | portable `.exe` (verified on the amd64 image). Not the NSIS installer: on Linux electron-builder runs its uninstaller under Wine, which the image does not carry |
| macOS `.dmg` | not built: needs Apple's tools |
