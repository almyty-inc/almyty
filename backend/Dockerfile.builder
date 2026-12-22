# Agent-app build worker (mode: worker).
#
# The full build toolchain on a glibc base, so a dedicated deployment can
# produce and sign every target — terminal apps and standalone binaries
# (bun), macOS artifacts (rcodesign, sign + notarise), Windows executables
# (osslsigncode), and desktop apps (electron-builder). It consumes the same
# build queue as the API; the API pods run with APP_BUILD_MODE=off so they
# do not grab jobs this worker is here to handle.
#
# Kept separate from the API image on purpose: compilers, packagers and
# signing tools do not belong in the request-serving pod. See
# docs/builder-image-topology.md.

# --- build the app (same as the API image) ---
FROM node:26-bookworm-slim AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build:ee && node scripts/ee-di-smoke.js

# --- runtime: the app plus the full build toolchain ---
FROM node:26-bookworm-slim AS worker
WORKDIR /app

ARG TARGETARCH
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl unzip xz-utils \
      osslsigncode \
      libarchive-tools fakeroot \
 && rm -rf /var/lib/apt/lists/*

# bun — terminal apps and standalone binaries.
RUN curl -fsSL https://bun.sh/install | bash \
 && mv /root/.bun/bin/bun /usr/local/bin/bun \
 && bun --version

# rcodesign — macOS signing and notarisation. The musl static build runs
# on glibc; arch-selected for amd64 and arm64.
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) RC_ARCH=x86_64 ;; \
      arm64) RC_ARCH=aarch64 ;; \
      *) RC_ARCH=x86_64 ;; \
    esac; \
    curl -sL "https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F0.29.0/apple-codesign-0.29.0-${RC_ARCH}-unknown-linux-musl.tar.gz" | tar xz -C /tmp; \
    mv /tmp/apple-codesign-*/rcodesign /usr/local/bin/rcodesign; \
    rm -rf /tmp/apple-codesign-*; \
    rcodesign --version

# The terminal client bun compiles, same as the API image: built from the
# repo's packages/chat-cli (copied from the builder stage, like the desktop
# shell below), so the worker carries the client of the same commit.
COPY --from=builder /app/packages/chat-cli /opt/almyty/chat-cli
RUN cd /opt/almyty/chat-cli \
 && rm -rf node_modules dist \
 && npm ci --no-audit --no-fund && npm run build && npm prune --omit=dev \
 && test -f /opt/almyty/chat-cli/dist/index.js
ENV APP_BUILD_CLIENT_ENTRY=/opt/almyty/chat-cli/dist/index.js
# The bun runtimes a cross-compiled terminal app embeds, fetched at image
# build so no build downloads one (build-toolchain.ts, APP_BUILD_BUN_RUNTIMES).
RUN set -eux; mkdir -p /opt/almyty/bun-runtimes /tmp/bun-prefetch; cd /tmp/bun-prefetch; \
    echo 'console.log(1)' > probe.js; \
    for target in bun-linux-x64 bun-linux-arm64 bun-windows-x64 bun-darwin-arm64 bun-darwin-x64; do \
      BUN_INSTALL_CACHE_DIR=/opt/almyty/bun-runtimes bun build probe.js --compile --target=$target --outfile probe-$target; \
    done; cd /; rm -rf /tmp/bun-prefetch; chmod -R a+rX /opt/almyty/bun-runtimes
ENV APP_BUILD_BUN_RUNTIMES=/opt/almyty/bun-runtimes

# The Electron shell a desktop build packages. Copied from the repo
# because it is a private workspace package, not published to npm. This
# is the reason the worker exists: electron-builder needs it, and it is
# not in the API image.
COPY --from=builder /app/packages/desktop-shell /opt/almyty/desktop-shell
ENV APP_BUILD_DESKTOP_SHELL=/opt/almyty/desktop-shell
# The packager, from the shell's own lockfile: electron-builder at the
# exact version the shell pins, with every dependency locked. The processor
# runs node_modules/.bin/electron-builder from here rather than asking npx
# for a package by name. Electron itself is fetched by electron-builder for
# the version each build names, so the install skips its download.
RUN cd /opt/almyty/desktop-shell \
 && ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --no-audit --no-fund \
 && test -x node_modules/.bin/electron-builder

# Production deps + the built app.
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder /app/dist-ee ./dist-ee

# This process is the build worker: consume build jobs, and only those.
ENV NODE_ENV=production
ENV APP_BUILD_MODE=worker
# electron-builder needs the terminal client + shell to package; those are
# resolved the same way the processor already resolves them.

CMD ["node", "dist-ee/src/main"]
