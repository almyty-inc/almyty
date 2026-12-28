import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  DESKTOP_SHELL_ENV,
  DESKTOP_UNAVAILABLE,
  ToolchainRunner,
  desktopToolchainProblem,
  hostLibc,
  resolveDesktopShell,
  toolchainReadiness,
} from '../build-toolchain';
import { handoffForBuild } from '../build-handoff';
import { AppBuildProcessor } from '../app-build.processor';
import { BuildStatus } from '../../../entities/app-build.entity';

/**
 * Second Look on staging (2026-12-28): capabilities said a Mac desktop
 * build could run, the build failed in 36 ms telling the customer to set
 * APP_BUILD_DESKTOP_SHELL, and the failed build carried the terminal app's
 * chmod instructions.
 */

const present: ToolchainRunner = { available: jest.fn(async () => true), run: jest.fn() };
const absent: ToolchainRunner = { available: jest.fn(async () => false), run: jest.fn() };

describe('desktop readiness checks what a desktop build needs', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'almyty-shell-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function shell(): string {
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{}');
    writeFileSync(join(dir, 'src', 'main.js'), '');
    return dir;
  }

  it('refuses a musl host whatever else is there', async () => {
    const problem = await desktopToolchainProblem(present, { libc: () => 'musl', shell: async () => shell() });
    expect(problem?.missing).toEqual(['glibc']);
    expect(problem?.detail).toMatch(/musl/);
  });

  it('refuses a host without the desktop shell', async () => {
    const problem = await desktopToolchainProblem(present, { libc: () => 'glibc', shell: async () => null });
    expect(problem?.missing).toEqual(['desktop-shell']);
    expect(problem?.detail).toContain(DESKTOP_SHELL_ENV);
  });

  it('needs electron-builder in the shell or npx to fetch it', async () => {
    const noPackager = await desktopToolchainProblem(absent, {
      libc: () => 'glibc',
      shell: async () => shell(),
      exists: async () => false,
    });
    expect(noPackager?.missing).toEqual(['npx']);

    const lockfileInstall = await desktopToolchainProblem(absent, {
      libc: () => 'glibc',
      shell: async () => shell(),
      exists: async () => true,
    });
    expect(lockfileInstall).toBeNull();
  });

  it('says a sentence for people, and keeps the operator detail apart', async () => {
    const result = await toolchainReadiness('desktop', present, {
      desktop: async () => ({ detail: 'musl host', missing: ['glibc'] }),
    });
    expect(result).toEqual({ ready: false, missing: ['glibc'], reason: DESKTOP_UNAVAILABLE, detail: 'musl host' });
    expect(result.reason).not.toMatch(/APP_BUILD|Set /);
  });

  it('is ready when nothing is missing', async () => {
    await expect(toolchainReadiness('desktop', present, { desktop: async () => null })).resolves.toEqual({
      ready: true,
      missing: [],
      reason: null,
    });
  });

  it('counts a shell directory only when it holds what a build copies', async () => {
    expect(await resolveDesktopShell({ [DESKTOP_SHELL_ENV]: dir }, '/nowhere')).toBeNull();
    shell();
    expect(await resolveDesktopShell({ [DESKTOP_SHELL_ENV]: dir }, '/nowhere')).toBe(dir);
  });

  it('reads the C library from the diagnostic report', () => {
    expect(hostLibc('linux', () => ({ header: { glibcVersionRuntime: '2.36' } }))).toBe('glibc');
    expect(hostLibc('linux', () => ({ header: {} }))).toBe('musl');
    expect(hostLibc('darwin', () => ({}))).toBeNull();
  });
});

describe('a desktop build with no shell on the host', () => {
  const orig = process.env[DESKTOP_SHELL_ENV];
  afterEach(() => {
    if (orig === undefined) delete process.env[DESKTOP_SHELL_ENV];
    else process.env[DESKTOP_SHELL_ENV] = orig;
  });

  it('tells the customer it cannot be built here, not which variable to set', async () => {
    process.env[DESKTOP_SHELL_ENV] = '/no/such/desktop-shell';
    const processor = new AppBuildProcessor({} as any, {} as any, {} as any);
    const error = jest.spyOn((processor as any).logger, 'error').mockImplementation(() => undefined);
    const result = await (processor as any).packageDesktop(
      { channelId: 'channel-1', platform: 'macos-arm64', target: 'desktop', version: '1.0.0' },
      '/tmp/w',
      '/tmp/o',
      {},
    );
    expect(result).toEqual({ ok: false, log: '', error: DESKTOP_UNAVAILABLE });
    // The operator detail goes to the server log instead.
    expect(error).toHaveBeenCalledWith(expect.stringContaining(DESKTOP_SHELL_ENV));
  });
});

describe('handoffForBuild', () => {
  const base = { platform: 'macos-arm64', signed: false, version: '1.0.0' };

  it('hands out nothing for a build that failed', () => {
    expect(handoffForBuild({ ...base, status: BuildStatus.FAILED, artifactKey: null }, 'Second Look', 'second-look')).toBeNull();
    expect(handoffForBuild({ ...base, status: BuildStatus.RUNNING, artifactKey: null }, 'Second Look', 'second-look')).toBeNull();
  });

  it('gives a desktop build the zipped-app instructions, not the terminal ones', () => {
    const handoff = handoffForBuild(
      { ...base, status: BuildStatus.SUCCEEDED, artifactKey: 'app-builds/o/c/b.zip' },
      'Second Look',
      'second-look',
    )!;
    expect(handoff.summary).toMatch(/unzip/i);
    expect(handoff.summary).toMatch(/Open Anyway|right-click/);
    expect(handoff.command).toBe("xattr -dr com.apple.quarantine '/Applications/Second Look.app'");
    expect(handoff.command).not.toMatch(/chmod/);
  });

  it('still gives a terminal build its chmod instructions', () => {
    const handoff = handoffForBuild(
      { ...base, status: BuildStatus.SUCCEEDED, artifactKey: 'app-builds/o/c/b' },
      'Second Look',
      'second-look',
    )!;
    expect(handoff.command).toMatch(/^chmod \+x/);
  });
});
