# Multi-stage build for production optimization.
#
# Node 26 is what CI runs (.github/workflows/ci.yml) and what every
# engines.node in this repo declares (>=26.0.0). Keep all three in
# lockstep — a CI/image split is how the jsdom `localStorage` clash
# and the `--permission` network gate both hid.
#
# The sandbox hardening depends on this runtime: `--permission`
# graduated from experimental in 24, and from 26 it also gates
# NETWORK access, so NodeSandboxService must grant net explicitly
# or every sandboxed JavaScript tool's fetch dies as "fetch failed".
# Do not change the major without auditing NodeSandboxService's
# execArgv plumbing.
FROM node:26-alpine AS base

# Install dependencies only when needed
FROM base AS deps
WORKDIR /app

# Copy package files
COPY package*.json ./
RUN npm ci --omit=dev

# Development image
FROM base AS development
WORKDIR /app

# Copy package files
COPY package*.json ./
RUN npm ci

# Copy source code
COPY . .

EXPOSE 3000

CMD ["npm", "run", "start:dev"]

# Build stage
FROM base AS builder
WORKDIR /app

# Copy package files and install all dependencies
COPY package*.json ./
RUN npm ci

# Copy source code and build the EE assembly (one-image open-core model:
# the image contains the EE modules, every EE route is entitlement-gated at
# runtime and 402s without a license token; `npm run build` gives pure OSS).
COPY . .
RUN npm run build:ee && node scripts/ee-di-smoke.js && echo "Build timestamp: $(date)"

# The terminal client bun compiles into a Terminal app channel's binary.
# Not a backend Node dependency; the processor only hands bun the path.
#
# Built from the monorepo's packages/chat-cli, which CI passes as a named
# build context (build-contexts: chat-client-src=./packages/chat-cli), so an
# image always carries the client of the same commit. A plain
# `docker build ./backend` has no such context and falls back to the
# published package below, which builds but may lag the source.
FROM node:26-alpine AS chat-client-published
WORKDIR /pkg
RUN npm pack @almyty/chat@1.5.18 >/dev/null \
 && tar xzf almyty-chat-*.tgz --strip-components=1 \
 && rm almyty-chat-*.tgz
FROM scratch AS chat-client-src
COPY --from=chat-client-published /pkg/ /

FROM base AS chat-client
WORKDIR /opt/almyty/chat-cli
COPY --from=chat-client-src / ./
RUN set -eux; \
    rm -rf node_modules; \
    if [ -d src ] && [ -f package-lock.json ]; then \
      npm ci --no-audit --no-fund && npm run build && npm prune --omit=dev; \
    else \
      npm install --omit=dev --no-audit --no-fund --no-package-lock; \
    fi; \
    rm -rf src; \
    test -f dist/index.js

# Production image
FROM base AS production
WORKDIR /app

# Create non-root user
RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nestjs

# Copy package files and install production dependencies
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy built application (EE layout: dist-ee/src + dist-ee/ee)
COPY --from=builder --chown=nestjs:nodejs /app/dist-ee ./dist-ee

# --- Agent-factory build toolchain -------------------------------------------
# The build processor runs in this pod (a BullMQ consumer), so the tools it
# shells out to have to be present or every build reports "not installed".
#
# bun compiles the terminal app and standalone binary; rcodesign signs and
# notarises macOS artifacts. Both run cleanly on alpine/musl.
#
# NOT here, on purpose: osslsigncode (Windows signing) is not packaged for
# alpine, and electron-builder (desktop apps) needs a glibc base. Those two
# belong in the dedicated glibc build-worker image described in
# docs/builder-image-topology.md; on this image a Windows-signing or desktop
# build reports a clear "not available on this deployment" rather than a crash.
ARG TARGETARCH
RUN apk add --no-cache libgcc libstdc++ curl
COPY --from=oven/bun:1-alpine /usr/local/bin/bun /usr/local/bin/bun
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) RC_ARCH=x86_64 ;; \
      arm64) RC_ARCH=aarch64 ;; \
      *) RC_ARCH=x86_64 ;; \
    esac; \
    curl -sL "https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F0.29.0/apple-codesign-0.29.0-${RC_ARCH}-unknown-linux-musl.tar.gz" \
      | tar xz -C /tmp; \
    mv /tmp/apple-codesign-*/rcodesign /usr/local/bin/rcodesign; \
    rm -rf /tmp/apple-codesign-*; \
    bun --version; \
    rcodesign --version
# The terminal client, built above from the same commit.
COPY --from=chat-client --chown=nestjs:nodejs /opt/almyty/chat-cli /opt/almyty/chat-cli
# The bun runtimes a cross-compiled terminal app embeds, fetched now so a
# build never downloads one: the pod's root filesystem is read-only, and a
# download into $HOME/.bun failed every macOS build in two seconds. bun reads
# them from here read-only (APP_BUILD_BUN_RUNTIMES, build-toolchain.ts).
RUN set -eux; \
    mkdir -p /opt/almyty/bun-runtimes /tmp/bun-prefetch; \
    cd /tmp/bun-prefetch; \
    echo 'console.log(1)' > probe.js; \
    for target in bun-linux-x64 bun-linux-arm64 bun-windows-x64 bun-darwin-arm64 bun-darwin-x64; do \
      BUN_INSTALL_CACHE_DIR=/opt/almyty/bun-runtimes bun build probe.js --compile --target=$target --outfile probe-$target; \
    done; \
    cd /; rm -rf /tmp/bun-prefetch /root/.bun; \
    ls /opt/almyty/bun-runtimes; \
    chmod -R a+rX /opt/almyty/bun-runtimes
# -----------------------------------------------------------------------------


USER nestjs

EXPOSE 3000

ENV NODE_ENV=production
ENV APP_BUILD_CLIENT_ENTRY=/opt/almyty/chat-cli/dist/index.js
ENV APP_BUILD_BUN_RUNTIMES=/opt/almyty/bun-runtimes

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "const http = require('http'); http.get('http://localhost:3000/health', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"

CMD ["node", "dist-ee/src/main"]
