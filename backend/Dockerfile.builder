# Agent-app build worker (almyty/app-builder, APP_BUILD_MODE=worker).
#
# The full build toolchain on a glibc base, so a dedicated deployment can
# produce and sign every target: terminal apps (bun), desktop apps
# (electron-builder: zipped .app for macOS, .AppImage for Linux, NSIS .exe
# for Windows, all from Linux), macOS signing and notarisation (rcodesign)
# and Windows signing (osslsigncode). It consumes the same build queue as
# the API; the API pods run with APP_BUILD_MODE=off.
#
# Kept separate from the API image on purpose: compilers, packagers and
# signing tools do not belong in the request-serving pod. See
# docs/builder-image-topology.md.
#
# The terminal client and the desktop shell come from the monorepo's
# packages/, passed as named build contexts so the image carries both from
# the same commit as the backend (CI does this in build-publish.yml):
#
#   docker build -f backend/Dockerfile.builder \
#     --build-context chat-client-src=packages/chat-cli \
#     --build-context desktop-shell-src=packages/desktop-shell \
#     backend

# --- placeholders, replaced by the named build contexts above ---
FROM scratch AS chat-client-src
FROM scratch AS desktop-shell-src

# --- build the app (same as the API image) ---
FROM node:26-bookworm-slim AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build:ee && node scripts/ee-di-smoke.js

# --- the terminal client bun compiles into a Terminal app ---
FROM node:26-bookworm-slim AS chat-client
WORKDIR /opt/almyty/chat-cli
COPY --from=chat-client-src / ./
RUN set -eux; \
    test -f package-lock.json || { echo "missing --build-context chat-client-src=packages/chat-cli" >&2; exit 1; }; \
    rm -rf node_modules dist; \
    npm ci --no-audit --no-fund && npm run build && npm prune --omit=dev; \
    rm -rf src; \
    test -f dist/index.js

# --- the Electron shell a desktop build packages ---
# electron-builder at the exact version the shell pins, every dependency
# from the shell's lockfile. The processor runs node_modules/.bin/
# electron-builder from here (build-toolchain electronBuilderCommand).
# Electron itself is fetched by electron-builder for the version the shell
# pins, into the worker's scratch cache, so the install skips it.
FROM node:26-bookworm-slim AS desktop-shell
WORKDIR /opt/almyty/desktop-shell
COPY --from=desktop-shell-src / ./
RUN set -eux; \
    test -f package-lock.json || { echo "missing --build-context desktop-shell-src=packages/desktop-shell" >&2; exit 1; }; \
    rm -rf node_modules; \
    ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --no-audit --no-fund; \
    test -x node_modules/.bin/electron-builder; \
    test -f src/main.js

# --- runtime: the app plus the full build toolchain ---
FROM node:26-bookworm-slim AS worker
WORKDIR /app

ARG TARGETARCH
# zip/unzip and libarchive for packaging, fakeroot for Linux packages,
# osslsigncode for Windows signing.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl unzip zip xz-utils \
      osslsigncode \
      libarchive-tools fakeroot \
 && rm -rf /var/lib/apt/lists/*

# bun: terminal apps. Copied from the official image rather than piped
# from an install script.
COPY --from=oven/bun:1-debian /usr/local/bin/bun /usr/local/bin/bun
RUN bun --version

# rcodesign: macOS signing and notarisation. The musl static build runs
# on glibc; arch-selected for amd64 and arm64.
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) RC_ARCH=x86_64 ;; \
      arm64) RC_ARCH=aarch64 ;; \
      *) RC_ARCH=x86_64 ;; \
    esac; \
    curl -fsSL "https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F0.29.0/apple-codesign-0.29.0-${RC_ARCH}-unknown-linux-musl.tar.gz" | tar xz -C /tmp; \
    mv /tmp/apple-codesign-*/rcodesign /usr/local/bin/rcodesign; \
    rm -rf /tmp/apple-codesign-*; \
    rcodesign --version

RUN groupadd --system --gid 1001 nodejs \
 && useradd --system --uid 1001 --gid nodejs --home-dir /tmp --no-create-home nestjs

COPY --from=chat-client /opt/almyty/chat-cli /opt/almyty/chat-cli
ENV APP_BUILD_CLIENT_ENTRY=/opt/almyty/chat-cli/dist/index.js

# The bun runtimes a cross-compiled terminal app embeds, fetched now so no
# build downloads one (build-toolchain.ts, APP_BUILD_BUN_RUNTIMES).
RUN set -eux; mkdir -p /opt/almyty/bun-runtimes /tmp/bun-prefetch; cd /tmp/bun-prefetch; \
    echo 'console.log(1)' > probe.js; \
    for target in bun-linux-x64 bun-linux-arm64 bun-windows-x64 bun-darwin-arm64 bun-darwin-x64; do \
      BUN_INSTALL_CACHE_DIR=/opt/almyty/bun-runtimes bun build probe.js --compile --target=$target --outfile probe-$target; \
    done; cd /; rm -rf /tmp/bun-prefetch /root/.bun; chmod -R a+rX /opt/almyty/bun-runtimes
ENV APP_BUILD_BUN_RUNTIMES=/opt/almyty/bun-runtimes

COPY --from=desktop-shell /opt/almyty/desktop-shell /opt/almyty/desktop-shell
ENV APP_BUILD_DESKTOP_SHELL=/opt/almyty/desktop-shell

# Production deps + the built app.
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder --chown=nestjs:nodejs /app/dist-ee ./dist-ee

USER nestjs

# This process is the build worker: it consumes build jobs. The pod runs
# on a read-only root filesystem with a writable /tmp, which is HOME and
# where Electron releases are cached between builds.
ENV NODE_ENV=production
ENV APP_BUILD_MODE=worker
ENV HOME=/tmp

CMD ["node", "dist-ee/src/main"]
