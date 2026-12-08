# CLI smoke tests

Smoke tests that run every almyty CLI against a real backend. They are part of the staging release gate (`npm run gate:staging`).

| File | Covers |
| --- | --- |
| `core-cli-smoke.test.ts` | `@almyty/cli`, `@almyty/auth`, `@almyty/agents` and `@almyty/skills`, plus the conventions the four share: one exit-code table, `--json` on every read command, `--flag=value` parsing, and the version read from `package.json` |
| `cli-smoke.test.ts` | `@almyty/chat`, `@almyty/mcp-server`, `@almyty/models` and `@almyty/credentials` |

The tests are skipped unless `RUN_CLI_SMOKE=1` is set, so a plain `npx vitest run` passes without a backend.

## Before you run them

1. Build every CLI package. Each one runs from its `dist/index.js`:

   ```bash
   for p in almyty-cli auth-cli agents-cli skills-cli chat-cli mcp-server models-cli credentials-cli; do
     (cd packages/$p && npm ci && npm run build)
   done
   ```

2. Sign in once, so `~/.almyty/credentials.json` holds a valid token for the backend you want to test:

   ```bash
   npx @almyty/auth login
   ```

3. Make sure that backend has at least one gateway with tools.

## Run them

Against your own login, from the repo root:

```bash
cd packages/cli-tests && npm ci && RUN_CLI_SMOKE=1 npx vitest run
```

As part of the staging gate, from the repo root:

```bash
npm run gate:staging
```

The gate builds the CLIs, signs in as the staging QA user in a throwaway `HOME`, runs these tests, and revokes that login's key afterwards.

## What they touch

The tests never log in and never write to `~/.almyty`; they only read the token from it. Install tests write into a temp directory and remove it afterwards. Some tests create things on the backend through your login (for example a copy of an agent) and delete them again.
