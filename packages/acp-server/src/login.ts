/**
 * `almyty-acp --login`: the ACP terminal auth method. Runs the browser
 * login of @almyty/auth, which writes ~/.almyty/credentials.json, the file
 * every almyty CLI (this server included) reads.
 */

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);

/** The @almyty/auth CLI script, from its installed package. */
export function authCliPath(): string {
  const pkgJson = require.resolve('@almyty/auth/package.json');
  const pkg = JSON.parse(readFileSync(pkgJson, 'utf8')) as { bin?: string | Record<string, string> };
  const bin = typeof pkg.bin === 'string' ? pkg.bin : (pkg.bin?.['almyty-auth'] ?? 'dist/index.js');
  return join(dirname(pkgJson), bin);
}

/** The command `--login` runs; `extraArgs` go to `almyty-auth login` (e.g. `--no-browser`). */
export function loginCommand(extraArgs: string[]): { command: string; args: string[] } {
  return { command: process.execPath, args: [authCliPath(), 'login', ...extraArgs] };
}

/** Run the login in this terminal and resolve with its exit code. */
export function runLogin(extraArgs: string[]): Promise<number> {
  const { command, args } = loginCommand(extraArgs);
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: 'inherit' });
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    child.on('error', (err) => {
      process.stderr.write(`Could not start the almyty login: ${err.message}\n`);
      resolve(1);
    });
  });
}
