import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * The commands that actually produce an artifact.
 *
 * Isolated behind one interface so the queue, the storage and the API
 * can be exercised without a toolchain present, and so a deployment
 * that lacks `bun` fails with a sentence saying so rather than
 * appearing to succeed and handing someone an empty file.
 *
 * Nothing here shells out to a string built from customer input. Every
 * argument is passed as an array element, because a build takes an app
 * name and a bundle identifier from a form, and those reach a process
 * boundary.
 */

export interface ToolchainResult {
  ok: boolean;
  /** Combined stdout and stderr, kept for the build log. */
  output: string;
  /** A sentence an operator can act on, when it failed. */
  error: string | null;
}

export interface ToolchainRunner {
  /** Whether the tool exists on this host at all. */
  available(tool: string): Promise<boolean>;
  run(tool: string, args: string[], options?: { cwd?: string; env?: Record<string, string> }): Promise<ToolchainResult>;
}

/** Ceiling on a single toolchain invocation. */
export const TOOLCHAIN_TIMEOUT_MS = 15 * 60 * 1000;

/** Cap on captured output, so one noisy build cannot fill a column. */
export const MAX_LOG_CHARS = 64_000;

export class ProcessToolchainRunner implements ToolchainRunner {
  async available(tool: string): Promise<boolean> {
    const result = await this.run('which', [tool]);
    return result.ok;
  }

  run(
    tool: string,
    args: string[],
    options: { cwd?: string; env?: Record<string, string> } = {},
  ): Promise<ToolchainResult> {
    return new Promise((resolve) => {
      let output = '';
      let settled = false;

      const finish = (result: ToolchainResult) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      const child = spawn(tool, args, {
        cwd: options.cwd,
        // Inherit nothing by default: a build container's environment
        // holds unrelated secrets, and the toolchain only needs what it
        // is explicitly handed.
        env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...(options.env ?? {}) },
        // No stdin. A build is not interactive, and a pipe nobody writes
        // to reads to a tool as a console it can prompt on: osslsigncode
        // ignored the password it was given and asked for one instead,
        // which fails in a way that looks like a bad certificate.
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const capture = (chunk: Buffer) => {
        if (output.length < MAX_LOG_CHARS) output += chunk.toString();
      };
      child.stdout?.on('data', capture);
      child.stderr?.on('data', capture);

      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish({
          ok: false,
          output,
          error: `The build ran longer than ${Math.round(TOOLCHAIN_TIMEOUT_MS / 60000)} minutes and was stopped.`,
        });
      }, TOOLCHAIN_TIMEOUT_MS);
      timer.unref?.();

      child.on('error', (err: any) => {
        clearTimeout(timer);
        finish({
          ok: false,
          output,
          error:
            err?.code === 'ENOENT'
              ? `${tool} is not installed on the build host.`
              : `Could not start ${tool}: ${err?.message ?? err}`,
        });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        finish({
          ok: code === 0,
          output,
          error: code === 0 ? null : `${tool} exited with code ${code}.`,
        });
      });
    });
  }
}

/** How a target reads to a person, rather than the enum value. */
export const TARGET_LABEL: Record<string, string> = {
  tui: 'Terminal app',
  desktop: 'Desktop app',
  web: 'Web chat',
};

/** The human name for a target, falling back to the raw value. */
export function targetLabel(target: string): string {
  return TARGET_LABEL[target] ?? target;
}

/** Which tool produces which target. */
export const TOOL_FOR_TARGET: Record<string, string> = {
  tui: 'bun',
  // electron-builder runs from the shell's lockfile install when there
  // is one and through npx (pinned) otherwise. Readiness for a desktop
  // build checks more than this (desktopToolchainProblem): the host's C
  // library, the shell, and one of the two packagers.
  desktop: 'npx',
};

/** bun's target triple for one of our platform ids. */
export const BUN_TARGETS: Record<string, string> = {
  'linux-x64': 'bun-linux-x64',
  'linux-arm64': 'bun-linux-arm64',
  'windows-x64': 'bun-windows-x64',
  'macos-arm64': 'bun-darwin-arm64',
  'macos-x64': 'bun-darwin-x64',
};

/**
 * Where bun finds the runtimes it embeds in a cross-compiled executable.
 *
 * A compile for another platform needs that platform's bun runtime, which
 * bun downloads on first use into BUN_INSTALL_CACHE_DIR (by default under
 * $HOME/.bun). The API image runs on a read-only root filesystem, so that
 * download failed with "Failed to extract executable for
 * bun-darwin-aarch64" two seconds into every macOS build. The image now
 * fetches every runtime we build for into this directory when it is built;
 * a read-only cache that already holds the runtime is all bun needs.
 */
export const PREFETCHED_BUN_RUNTIMES_ENV = 'APP_BUILD_BUN_RUNTIMES';

/**
 * Where a build host without the prefetched runtimes lets bun download
 * them: under the temp directory, the one place a read-only container can
 * write, and shared between builds so a runtime is fetched once per pod.
 */
export function bunScratchCache(base: string = tmpdir()): string {
  return join(base, 'almyty-bun-cache');
}

/** Whether `dir` holds bun's runtime for `bunTarget`, which bun names `<target>-v<version>`. */
export async function hasBunRuntime(
  dir: string,
  bunTarget: string,
  readdir: (path: string) => Promise<string[]> = (path) => fs.readdir(path),
): Promise<boolean> {
  const entries = await readdir(dir).catch(() => [] as string[]);
  return entries.some((name) => name.startsWith(`${bunTarget}-v`));
}

/**
 * The environment one bun compile runs with.
 *
 * Every directory bun might write to is named, and each is writable: the
 * runtime cache (BUN_INSTALL_CACHE_DIR), its install root and HOME (which
 * it falls back to for both), the temp directory, and XDG's cache. The
 * transpiler cache is switched off rather than pointed somewhere, since a
 * build compiles once and never reads it back.
 */
export function bunEnv(paths: { cacheDir: string; home: string; tmp: string }): Record<string, string> {
  return {
    HOME: paths.home,
    BUN_INSTALL: join(paths.home, '.bun'),
    BUN_INSTALL_CACHE_DIR: paths.cacheDir,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
    XDG_CACHE_HOME: join(paths.home, '.cache'),
    TMPDIR: paths.tmp,
    TMP: paths.tmp,
    TEMP: paths.tmp,
    DO_NOT_TRACK: '1',
  };
}

/**
 * Set up the directories for one compile and return its environment.
 *
 * The prefetched runtimes when they hold this target, read-only as they
 * are; otherwise the shared scratch cache, created on demand. HOME and the
 * temp directory live in the build's own scratch directory, removed with it.
 */
export async function prepareBunEnv(
  bunTarget: string,
  workDir: string,
  env: NodeJS.ProcessEnv = process.env,
  scratchBase: string = tmpdir(),
): Promise<{ env: Record<string, string>; cacheDir: string; prefetched: boolean }> {
  const prefetchedDir = env[PREFETCHED_BUN_RUNTIMES_ENV];
  const prefetched = !!prefetchedDir && (await hasBunRuntime(prefetchedDir, bunTarget));
  const cacheDir = prefetched ? prefetchedDir! : bunScratchCache(scratchBase);
  if (!prefetched) await fs.mkdir(cacheDir, { recursive: true });

  const home = join(workDir, 'home');
  const tmp = join(workDir, 'tmp');
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(tmp, { recursive: true });
  return { env: bunEnv({ cacheDir, home, tmp }), cacheDir, prefetched };
}

/**
 * Why bun could not get the runtimes for `bunTargets`, or null when it can.
 *
 * Fine when every runtime is prefetched. Otherwise bun downloads into the
 * scratch cache, so that has to be writable: probed with a real write,
 * because a directory that exists on a read-only filesystem looks fine
 * until the download fails in the middle of a build.
 */
export async function bunCacheProblem(
  bunTargets: string[],
  env: NodeJS.ProcessEnv = process.env,
  scratchBase: string = tmpdir(),
): Promise<string | null> {
  const prefetchedDir = env[PREFETCHED_BUN_RUNTIMES_ENV];
  if (prefetchedDir) {
    const present = await Promise.all(bunTargets.map((target) => hasBunRuntime(prefetchedDir, target)));
    if (present.every(Boolean)) return null;
  }

  const cacheDir = bunScratchCache(scratchBase);
  const probe = join(cacheDir, `.write-probe-${process.pid}-${Date.now()}`);
  try {
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(probe, '');
    await fs.rm(probe, { force: true });
    return null;
  } catch (err: any) {
    return `bun has nowhere to keep the runtimes it builds with: the temp directory is not writable (${err?.code ?? 'unknown error'}). Give the build host a writable temp directory, or prefetch the runtimes into ${PREFETCHED_BUN_RUNTIMES_ENV}.`;
  }
}

/** Where the build host's desktop shell is configured. */
export const DESKTOP_SHELL_ENV = 'APP_BUILD_DESKTOP_SHELL';

/** What a person reads when this deployment cannot build desktop apps. */
export const DESKTOP_UNAVAILABLE = "Desktop apps can't be built on this deployment yet.";

/** What a person reads when this deployment cannot build terminal apps. */
export const TERMINAL_UNAVAILABLE = "Terminal apps can't be built on this deployment yet.";

const pathExists = async (path: string): Promise<boolean> => !!(await fs.stat(path).catch(() => null));

/**
 * Where the desktop shell lives on this host, or null.
 *
 * Explicit configuration, then the monorepo layout. A directory only
 * counts when it holds what a build copies out of it (package.json and
 * src/main.js), so a stray empty path does not pass as a shell.
 */
export async function resolveDesktopShell(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  exists: (path: string) => Promise<boolean> = pathExists,
): Promise<string | null> {
  const dir = env[DESKTOP_SHELL_ENV] || join(cwd, '..', 'packages', 'desktop-shell');
  const complete = (await exists(join(dir, 'package.json'))) && (await exists(join(dir, 'src', 'main.js')));
  return complete ? dir : null;
}

let cachedLibc: 'glibc' | 'musl' | null | undefined;

/**
 * The C library a Linux host runs, or null off Linux.
 *
 * electron-builder's helper binaries are glibc builds, so a musl host
 * (the Alpine API image) cannot package a desktop app at all. Node's
 * diagnostic report names the glibc runtime when there is one.
 */
export function hostLibc(
  platform: string = process.platform,
  report: () => any = () => (process as any).report?.getReport?.(),
): 'glibc' | 'musl' | null {
  if (platform !== 'linux') return null;
  const header = report()?.header ?? {};
  return header.glibcVersionRuntime ? 'glibc' : 'musl';
}

function cachedHostLibc(): 'glibc' | 'musl' | null {
  if (cachedLibc === undefined) cachedLibc = hostLibc();
  return cachedLibc;
}

/**
 * Why this host cannot package a desktop app, for the operator's log, or
 * null when it can: a glibc host (or a Mac or Windows one), the desktop
 * shell, and electron-builder from the shell's install or through npx.
 */
export async function desktopToolchainProblem(
  runner: ToolchainRunner,
  deps: {
    libc?: () => 'glibc' | 'musl' | null;
    shell?: () => Promise<string | null>;
    exists?: (path: string) => Promise<boolean>;
  } = {},
): Promise<{ detail: string; missing: string[] } | null> {
  if ((deps.libc ?? cachedHostLibc)() === 'musl') {
    return {
      detail:
        'Desktop builds need a glibc host and this one runs musl (Alpine). Run them on the app-builder worker (backend/Dockerfile.builder, APP_BUILD_MODE=worker).',
      missing: ['glibc'],
    };
  }
  const shell = await (deps.shell ?? (() => resolveDesktopShell()))();
  if (!shell) {
    return {
      detail: `The desktop shell is not on this host: ${DESKTOP_SHELL_ENV} is unset or does not point at a copy of packages/desktop-shell.`,
      missing: ['desktop-shell'],
    };
  }
  const local = await (deps.exists ?? pathExists)(localElectronBuilderPath(shell));
  if (!local && !(await runner.available('npx'))) {
    return {
      detail: "electron-builder is not installed in the desktop shell and npx is not available to fetch it.",
      missing: ['npx'],
    };
  }
  return null;
}

/**
 * Whether this host can build a target at all, and what is missing.
 *
 * Checked before queueing rather than inside the job, so an operator
 * finds out immediately instead of watching something sit queued and
 * then fail. `reason` is what the person pressing Build reads; `detail`,
 * when there is one, is the operator's version, for the server log.
 */
export async function toolchainReadiness(
  target: string,
  runner: ToolchainRunner,
  options: {
    bunCache?: () => Promise<string | null>;
    desktop?: () => Promise<{ detail: string; missing: string[] } | null>;
  } = {},
): Promise<{ ready: boolean; missing: string[]; reason: string | null; detail?: string }> {
  const tool = TOOL_FOR_TARGET[target];
  if (!tool) {
    return {
      ready: false,
      missing: [],
      reason: `${targetLabel(target)} does not produce a downloadable file.`,
    };
  }

  if (target === 'desktop') {
    const problem = await (options.desktop ?? (() => desktopToolchainProblem(runner)))();
    return problem
      ? { ready: false, missing: problem.missing, reason: DESKTOP_UNAVAILABLE, detail: problem.detail }
      : { ready: true, missing: [], reason: null };
  }

  const present = await runner.available(tool);
  if (!present) {
    return {
      ready: false,
      missing: [tool],
      reason: `This deployment cannot build the ${targetLabel(target)} because ${tool} is not installed on the build host.`,
    };
  }

  if (tool === 'bun') {
    const problem = await (options.bunCache ?? (() => bunCacheProblem(Object.values(BUN_TARGETS))))();
    if (problem) return { ready: false, missing: [], reason: problem };
  }
  return { ready: true, missing: [], reason: null };
}

/**
 * Modules the terminal client's bundle gets as an empty stand-in.
 *
 * ink imports react-devtools-core from a devtools module it only loads
 * when DEV=true. Bun resolves imports statically, so the build failed
 * over a package the client never installs; marking it external let the
 * build through and then the binary died on launch with "Cannot find
 * package 'react-devtools-core'", because the compiled bundle resolves
 * the external import when it loads. A stub module satisfies both: the
 * import resolves, and the code that would use it never runs.
 */
export const BUNDLE_STUBS: readonly string[] = Object.freeze(['react-devtools-core']);

/** What a stubbed module exports: enough of devtools' surface that nothing calling it throws. */
export const STUB_MODULE_SOURCE = 'export default { initialize() {}, connectToDevTools() {} };';

/**
 * The script bun runs to compile the terminal app.
 *
 * The bun CLI has no way to swap a module for a stub, so the compile goes
 * through Bun.build with a resolver plugin. Written into the build's
 * scratch directory and run there; it takes the entry, the target and
 * the output path as arguments and holds no customer input. `.env` and
 * bunfig autoloading are off: the binary runs on someone else's machine,
 * and a `.env` in whatever directory they start it from must not
 * configure it.
 */
export function bunBuildScript(stubs: readonly string[] = BUNDLE_STUBS): string {
  const filter = `^(${stubs.map((name) => name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')})$`;
  return `// Written by the almyty build processor. Usage: bun build.mjs <entry> <target> <outfile>
const [entry, target, outfile] = process.argv.slice(2);
const stubs = {
  name: 'almyty-stubs',
  setup(build) {
    build.onResolve({ filter: new RegExp(${JSON.stringify(filter)}) }, (args) => ({ path: args.path, namespace: 'almyty-stub' }));
    build.onLoad({ filter: /.*/, namespace: 'almyty-stub' }, () => ({ contents: ${JSON.stringify(STUB_MODULE_SOURCE)}, loader: 'js' }));
  },
};
const result = await Bun.build({
  entrypoints: [entry],
  compile: { target, outfile, autoloadDotenv: false, autoloadBunfig: false },
  plugins: [stubs],
});
if (!result.success) {
  for (const log of result.logs) console.error(String(log));
  process.exit(1);
}
console.log('compiled ' + target);
`;
}

/** The file name the build script is written under, in the build's scratch directory. */
export const BUN_BUILD_SCRIPT = 'build.mjs';

/** Arguments for compiling the terminal client to a single executable through the build script. */
export function bunCompileArgs(
  script: string,
  entry: string,
  bunTarget: string,
  outfile: string,
): string[] {
  return [script, entry, bunTarget, outfile];
}

/**
 * The entry a terminal app is compiled from: its baked configuration,
 * then the client.
 *
 * Two imports in this order rather than one file, because imports are
 * evaluated before the importing module's own code: the configuration
 * module runs first, so the client sees it from its first line. The
 * configuration is data serialised with JSON.stringify, which is a valid
 * JavaScript expression; nothing from the channel is spliced in as code.
 */
export function appEntrySources(config: unknown, clientEntry: string): { entry: string; config: string } {
  return {
    config: `globalThis.__ALMYTY_APP__ = Object.freeze(${JSON.stringify(config)});\n`,
    entry: `import './app-config.mjs';\nimport ${JSON.stringify(clientEntry)};\n`,
  };
}

/**
 * electron-builder's platform and architecture flags for one of our
 * platform ids.
 *
 * All of them build on a Linux (glibc) host, verified on the app-builder
 * image: the zipped .app for macOS (electron-builder skips signing off a
 * Mac, which rcodesign does afterwards), the AppImage for Linux and the
 * portable .exe for Windows. Only a .dmg would need a Mac.
 *
 * Windows is `portable`, a single .exe that runs without installing, not
 * `nsis`: building the NSIS installer on Linux runs its uninstaller under
 * Wine, which the worker image does not carry (it failed with "spawn wine
 * ENOENT" after makensis had already written the installer).
 */
export const ELECTRON_TARGETS: Record<string, { platform: string; arch: string; format: string }> = {
  'linux-x64': { platform: '--linux', arch: '--x64', format: 'AppImage' },
  'linux-arm64': { platform: '--linux', arch: '--arm64', format: 'AppImage' },
  'windows-x64': { platform: '--win', arch: '--x64', format: 'portable' },
  'macos-arm64': { platform: '--mac', arch: '--arm64', format: 'zip' },
  'macos-x64': { platform: '--mac', arch: '--x64', format: 'zip' },
};

/**
 * A name a package manager will accept for the executable.
 *
 * Linux rejects anything outside letters, digits, hyphens, underscores,
 * dots and spaces, and a slug can be shaped by a customer.
 */
export function safeExecutableName(slug: string): string {
  const cleaned = slug.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|(?<!-)-+$/g, '');
  return cleaned || 'app';
}

/**
 * The Electron release the shell is packaged against: the exact version
 * the shell's own package.json pins, or null when it pins none.
 *
 * Passed explicitly because electron-builder resolves the runtime from
 * an installed node_modules or a fixed version in package.json, and a
 * build directory has neither: it is a copy of the shell with no
 * install step. A range fails outright rather than picking a release.
 *
 * Read from the shell rather than written down here. This was a
 * constant, 33.2.0, while the shell pinned 39.8.10: every desktop build
 * shipped a runtime six majors older than the one the shell is developed
 * and tested on. The shell's pin is now the one place the version lives.
 */
export function electronVersionOf(shellPackageJson: unknown): string | null {
  const pkg = (shellPackageJson ?? {}) as {
    dependencies?: Record<string, unknown>;
    devDependencies?: Record<string, unknown>;
  };
  const pinned = pkg.devDependencies?.electron ?? pkg.dependencies?.electron;
  return typeof pinned === 'string' && /^\d+\.\d+\.\d+$/.test(pinned) ? pinned : null;
}

/**
 * The electron-builder release every desktop build is packaged with.
 *
 * Exactly the version packages/desktop-shell pins in its package.json and
 * lockfile (a spec holds the two together). The packager used to be
 * fetched as `npx --yes electron-builder`: whatever npm called latest at
 * build time, downloaded and run on the machine that holds customers'
 * signing certificates.
 */
export const ELECTRON_BUILDER_VERSION = '26.18.0';

/** Where the shell's lockfile install puts the electron-builder binary. */
export function localElectronBuilderPath(shellDir: string): string {
  return join(shellDir, 'node_modules', '.bin', 'electron-builder');
}

/**
 * The command that runs electron-builder with `args`.
 *
 * The binary the shell's lockfile installed when it is there (the build
 * worker image runs `npm ci` in the shell for exactly this), so every
 * dependency of the packager is the locked one. Without it, npx fetches
 * the pinned release and nothing else: never a bare package name.
 */
export async function electronBuilderCommand(
  shellDir: string,
  args: string[],
  exists: (path: string) => Promise<boolean> = async (path) => !!(await fs.stat(path).catch(() => null)),
): Promise<{ tool: string; args: string[] }> {
  const local = localElectronBuilderPath(shellDir);
  if (await exists(local)) return { tool: local, args };
  return { tool: 'npx', args: ['--yes', `electron-builder@${ELECTRON_BUILDER_VERSION}`, ...args] };
}

/**
 * Arguments for packaging the desktop shell, for electron-builder itself
 * (electronBuilderCommand decides what runs them).
 *
 * `--publish never` because a build must never push anything anywhere;
 * this produces a file and stops. `--config.<...>` sets identity from
 * the app rather than from a checked-in config, so the artifact carries
 * the customer's name and bundle identifier.
 */
export function electronBuilderArgs(options: {
  platformId: string;
  projectDir: string;
  outputDir: string;
  productName: string;
  appId: string;
  version: string;
  /** Filesystem-safe name for the executable inside the package. */
  executableName: string;
  /** The exact Electron release to package: electronVersionOf(the shell's package.json). */
  electronVersion: string;
}): string[] | null {
  const target = ELECTRON_TARGETS[options.platformId];
  if (!target) return null;

  return [
    // The format is named rather than left to the platform default.
    // `--linux` alone builds every default target, which on Linux means
    // it also tries to produce a snap and fails the whole build on it.
    target.platform,
    target.format,
    target.arch,
    '--projectDir',
    options.projectDir,
    '--publish',
    'never',
    `--config.productName=${options.productName}`,
    `--config.appId=${options.appId}`,
    `--config.directories.output=${options.outputDir}`,
    `--config.electronVersion=${options.electronVersion}`,
    // The build's version, not the shell's. Without this every artifact
    // carries the shell's package.json version, so an update looks
    // identical to what it replaces.
    `--config.extraMetadata.version=${options.version}`,
    `--config.buildVersion=${options.version}`,
    // Derived from the product, not from the npm package name. The
    // shell is published as "@almyty/desktop-shell", and Linux refuses
    // an executable called "@almytydesktop-shell". Linux only: on macOS
    // the executable name also names the bundle, and the app should
    // install as "<product>.app", the name the handoff points at.
    `--config.linux.executableName=${options.executableName}`,
    // Otherwise electron-builder picks Utility and says so on every
    // build. Choosing it deliberately is the same answer without the
    // warning.
    '--config.linux.category=Utility',
    // Signing is ours to do afterwards, with the customer's own
    // certificate. Letting electron-builder attempt it would pick up
    // whatever identity happens to be in the build host's keychain.
    '--config.mac.identity=null',
    '--config.win.signAndEditExecutable=false',
  ];
}
