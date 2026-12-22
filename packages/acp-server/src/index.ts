#!/usr/bin/env node

/**
 * @almyty/acp-server — ACP agent server for almyty.
 *
 * Exposes almyty agents via the Agent Client Protocol (ACP) over ndjson
 * stdio. Compatible with Zed, JetBrains AI, and other ACP clients.
 *
 * Usage:
 *   npx @almyty/acp-server              Serve; sessions start on the default agent
 *   npx @almyty/acp-server my-agent     Serve; sessions start on this agent
 *   npx @almyty/acp-server --login      Log in (browser) and exit
 *
 * Environment:
 *   ALMYTY_URL     Base URL of the almyty backend (default: https://api.almyty.com)
 *   ALMYTY_TOKEN   API key (auto-read from ~/.almyty/credentials.json)
 *   ALMYTY_ORG     Organization slug or id (default: the key's own, or <org> of <org>/<agent>)
 */

import * as readline from 'node:readline';
import { resolveCredentials } from './auth.js';
import { AlmytyProxy, organizationHint } from './proxy.js';
import { AlmytyAcpAgent, LOGIN_FLAG } from './agent.js';
import { SessionStore } from './session.js';
import { createLineHandler } from './dispatch.js';
import { runLogin } from './login.js';
import { VERSION } from './version.js';

// ── Argument parsing ─────────────────────────────────────────────

const args = process.argv.slice(2);
const HELP_FLAGS = ['--help', '-h'];
const VERSION_FLAGS = ['--version', '-v'];

// Checked before help so `almyty-acp --version --help` answers the
// narrower question.
if (args.some((a) => VERSION_FLAGS.includes(a))) {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}

if (args.includes(LOGIN_FLAG)) {
  // The ACP terminal auth method: the client reruns us with --login.
  runLogin(args.filter((a) => a !== LOGIN_FLAG)).then((code) => process.exit(code));
} else if (args.some((a) => HELP_FLAGS.includes(a))) {
  const text = `
@almyty/acp-server v${VERSION} — Expose almyty agents via the Agent Client Protocol

Usage:
  almyty-acp                Serve; each session starts on your default agent
  almyty-acp <agent>        Serve; each session starts on this agent
  almyty-acp acme/my-agent
  almyty-acp --login        Log in through the browser, then exit

Without <agent>, sessions start on the organization's most recently edited
active agent. Switch agents in a session with its "Agent" option.

Options:
      --login    Log in (runs \`npx @almyty/auth login\`; its flags pass through).
  -h, --help     Show this help.
  -v, --version  Print the version.

Environment:
  ALMYTY_URL    Backend URL (default: https://api.almyty.com)
  ALMYTY_TOKEN  API key (or auto-read from ~/.almyty/credentials.json)
  ALMYTY_ORG    Organization slug or id to work in (default: the key's own,
                or the org of <org>/<agent>)

Docs: https://docs.almyty.com/cli/acp-server
`;
  // Write help to stdout (not stderr) so piping works
  process.stdout.write(text.trimStart());
  process.exit(0);
} else {
  main(args.find((a) => !a.startsWith('-'))).catch((err) => {
    process.stderr.write(`Fatal error: ${err instanceof Error ? err.message : err}\n`);
    process.exit(1);
  });
}

// ── Main ─────────────────────────────────────────────────────────

/** A backend client from the credentials on hand; read again on every call until there are some. */
function connectFor(agentRef: string | undefined): () => AlmytyProxy | null {
  return () => {
    const creds = resolveCredentials();
    return creds ? new AlmytyProxy(creds.url, creds.token, organizationHint(agentRef, creds.organizationId)) : null;
  };
}

async function main(agentRef: string | undefined): Promise<void> {
  // Send function: write ndjson to stdout
  const send = (msg: object): void => {
    try {
      process.stdout.write(JSON.stringify(msg) + '\n');
    } catch (err) {
      process.stderr.write(`[acp] Failed to serialize: ${err}\n`);
    }
  };

  // Start listening on stdin IMMEDIATELY: Zed expects the process to be
  // ready for JSON-RPC as soon as it spawns. Credentials and the agent are
  // looked up when a request needs them, so `initialize` answers without
  // either.
  const agent = new AlmytyAcpAgent({ connect: connectFor(agentRef), agentRef, send, sessionStore: new SessionStore() });
  const handleLine = createLineHandler({ resolveAgent: async () => agent, send });

  const rl = readline.createInterface({ input: process.stdin, terminal: false });

  rl.on('line', handleLine);

  // Handle stdin close (client disconnected)
  rl.on('close', () => {
    process.stderr.write('[acp] Client disconnected. Shutting down.\n');
    agent.shutdown();
    process.exit(0);
  });

  // Handle process signals
  const shutdown = (): void => {
    process.stderr.write('[acp] Shutting down.\n');
    agent.shutdown();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // Handle uncaught errors — never crash the stdio process
  process.on('uncaughtException', (err) => {
    process.stderr.write(`[acp] Uncaught exception: ${err}\n`);
  });

  process.on('unhandledRejection', (err) => {
    process.stderr.write(`[acp] Unhandled rejection: ${err}\n`);
  });
}
