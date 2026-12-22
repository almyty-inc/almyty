import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { ProcessManager, type AdapterFactory } from '../src/process-manager.js';
import { dispatchHandler, type HandlerContext } from '../src/handlers.js';
import { gitAuthForShell } from '../src/hosted-setup.js';

/**
 * A hosted-environment trial (2026-12-22): the environment's repo token
 * was used for the clone only, so `git push` from the agent's shell had no
 * credential and the agent had to hand-make a credential helper. Every
 * shell.exec on a hosted runner now carries git's Authorization header for
 * the repository's host, through GIT_CONFIG_* variables: real git reads
 * it, and no file, remote URL or command line holds the token.
 */
const TOKEN = 'ghs_fakeRepoTokenForTests123';
const env = { ALMYTY_REPO_URL: 'https://github.com/acme/app.git', ALMYTY_GIT_TOKEN: TOKEN };

const noSpawn: AdapterFactory = { spawnPty: async () => { throw new Error('unused'); }, spawnPipe: async () => { throw new Error('unused'); } };

function ctxWith(shellEnv: Record<string, string>): HandlerContext {
  return {
    processes: new ProcessManager(noSpawn, 2),
    runnerName: 'hosted',
    labels: {},
    maxConcurrent: 2,
    config: { defaultIsolation: 'host', maxConcurrent: 2, allowedCwdRoots: [], denyPatterns: [], networkBlocked: false, installBlocked: false },
    shellEnv,
  };
}

describe('git credentials in a hosted workspace', () => {
  it('scopes the header to the repository host, https only', () => {
    const auth = gitAuthForShell(env);
    expect(auth.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraHeader');
    expect(auth.GIT_CONFIG_VALUE_0).toBe(`Authorization: Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`);
    expect(gitAuthForShell({ ALMYTY_REPO_URL: 'git@github.com:acme/app.git', ALMYTY_GIT_TOKEN: TOKEN })).toEqual({});
    expect(gitAuthForShell({ ALMYTY_REPO_URL: env.ALMYTY_REPO_URL })).toEqual({});
    expect(gitAuthForShell({})).toEqual({});
  });

  it('git run through shell.exec sees the header for the host, and the remote holds no token', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'almyty-git-auth-'));
    try {
      execFileSync('git', ['init', '-q', ws]);
      execFileSync('git', ['-C', ws, 'remote', 'add', 'origin', env.ALMYTY_REPO_URL]);
      const resp = await dispatchHandler(ctxWith(gitAuthForShell(env)), {
        method: 'shell.exec',
        workspaceId: 'ws-1',
        workspaceCwd: ws,
        params: { command: 'git config --get http.https://github.com/.extraheader; git remote -v' },
      });
      expect(resp.ok).toBe(true);
      const out = (resp.result as any).stdout as string;
      expect(out).toContain('Authorization: Basic ');
      // The remote is as it was cloned: no token in it.
      expect(out).toMatch(/origin\s+https:\/\/github\.com\/acme\/app\.git \(push\)/);
      expect(out).not.toContain(TOKEN);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('a call\'s own variables win over the runner\'s', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'almyty-git-auth-'));
    try {
      const resp = await dispatchHandler(ctxWith({ ...gitAuthForShell(env), MARK: 'runner' }), {
        method: 'shell.exec',
        workspaceId: 'ws-1',
        workspaceCwd: ws,
        params: { command: 'printf %s "$MARK"', env: { MARK: 'call' } },
      });
      expect((resp.result as any).stdout).toBe('call');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
