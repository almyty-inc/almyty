import { InjectQueue, Process, Processor } from '@nestjs/bull';
import { Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import type { Job, Queue } from 'bull';
import { promises as fs } from 'fs';
import { hostname, tmpdir } from 'os';
import { join } from 'path';
import { randomBytes } from 'crypto';

import { AppBuildsService, APP_BUILD_QUEUE } from './app-builds.service';
import { BuildSignerService } from './build-signer.service';
import { buildMode } from './build-mode';
import { HEARTBEAT_INTERVAL_MS, WORKER_HEARTBEAT_KEY, collectHeartbeat } from './build-worker-heartbeat';
import {
  BUN_TARGETS,
  DESKTOP_SHELL_ENV,
  DESKTOP_UNAVAILABLE,
  ELECTRON_TARGETS,
  ProcessToolchainRunner,
  BUN_BUILD_SCRIPT,
  TERMINAL_UNAVAILABLE,
  appEntrySources,
  bunBuildScript,
  bunCompileArgs,
  prepareBunEnv,
  electronBuilderArgs,
  electronBuilderCommand,
  electronVersionOf,
  resolveDesktopShell,
  safeExecutableName,
} from './build-toolchain';
import { artifactExtension, type MacPackaging } from './build-targets';
import { BuildStatus } from '../../entities/app-build.entity';
import { hostedChatUrl } from '../gateways/channels/hosted-chat.config';
import { effectiveBranding } from './channel-rules';
import { writeBrandingIcon } from './build-icon';
import { FilesService } from '../files/files.service';
import { resolveClientEntry } from './build-client-entry';
import { buildVersionError, bundleIdError, defaultBundleId } from './channel-rules';
import { terminalChatSlug } from './channel-publish';

interface BuildJob {
  buildId: string;
  macPackaging?: MacPackaging;
}

/** Job name for the periodic clear-out of expired artifacts. */
export const ARTIFACT_SWEEP_JOB = 'artifact-sweep';

/**
 * Stable jobId for the repeatable sweep so restarts do not stack
 * duplicate schedules, and a changed cron evicts the stale one.
 */
const SWEEP_REPEAT_JOB_ID = 'app-artifact-sweep';

/**
 * Hourly. An artifact's own expiry decides when it stops being
 * downloadable; this only decides how promptly the bytes stop costing
 * storage after that.
 */
const DEFAULT_SWEEP_CRON = '17 * * * *';

/**
 * Turns a queued build into a file someone can download.
 *
 * Each build gets its own scratch directory, removed whatever happens.
 * A build container is shared across tenants, so leaving one customer's
 * bundle identifier, icon and compiled binary lying around for the next
 * build to find is not acceptable even when nothing reads it.
 */
/**
 * One line an operator can read, from whatever the toolchain threw.
 *
 * Node errors arrive as a message plus a require stack of absolute
 * paths. Those say nothing to the person who pressed Build and describe
 * the build host to anyone who can see the panel.
 */
export function operatorMessage(err: any): string {
  const raw = (err?.message ?? String(err ?? '')).trim();
  const firstLine = raw.split('\n')[0].trim();
  if (!firstLine) return 'The build failed.';

  // Only ABSOLUTE paths become a placeholder. A module specifier like
  // "@almyty/chat/dist/index.js" says which dependency is missing and
  // reveals nothing about the host, so the lookbehind keeps it.
  return firstLine
    .replace(/(?<![\w@.-])(?:[A-Za-z]:)?[\\/](?:[\w.@-]+[\\/])*[\w.@-]+/g, '<path>')
    .slice(0, 500);
}

/**
 * The public address of this deployment's API, which a terminal app built
 * here talks to: BASE_URL, as everything else that hands out an API link
 * reads it. Null when unset, so the build fails with a sentence instead of
 * shipping a binary that points at localhost.
 */
export function publicApiUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  let url = (env.BASE_URL || env.API_BASE_URL || '').trim();
  while (url.endsWith('/')) url = url.slice(0, -1);
  return url || null;
}

/**
 * What a terminal app knows about itself, baked in at build time.
 *
 * The agent it talks to, the API of the deployment that built it, the
 * channel it is, the chat address it reaches the agent on as a visitor,
 * and the channel's look. The app reads the live branding from that
 * address when it starts; this copy is what it shows until then, or when
 * the address cannot be reached. Nothing here is a secret: anyone with the
 * binary can read it, and the address answers under the channel's visitor
 * rules like the web chat does.
 */
export function terminalAppConfig(
  channel: { id: string; agent: any },
  apiUrl: string,
  version: string | null,
): Record<string, unknown> {
  const agent = channel.agent;
  const branding = effectiveBranding(agent, channel as any);
  const orgSlug: string | undefined = agent.organization?.slug;
  const agentSlug = String(agent.name ?? '').toLowerCase().trim().replace(/\s+/g, '-');
  return {
    v: 1,
    apiUrl,
    channelId: channel.id,
    chatSlug: terminalChatSlug(channel.id),
    agent: { id: agent.id, name: agent.name, ref: orgSlug ? `${orgSlug}/${agentSlug}` : agentSlug },
    branding: {
      appName: branding.appName || agent.name,
      primaryColor: branding.primaryColor ?? null,
      greeting: branding.greeting ?? null,
      theme: branding.theme ?? 'auto',
      aiDisclosure: branding.aiDisclosure ?? null,
    },
    version: version ?? null,
  };
}

@Processor(APP_BUILD_QUEUE)
export class AppBuildProcessor implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AppBuildProcessor.name);
  private readonly toolchain = new ProcessToolchainRunner();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private readonly workerName = hostname();
  private lastProblems: string | null = null;

  constructor(
    private readonly builds: AppBuildsService,
    private readonly signer: BuildSignerService,
    @InjectQueue(APP_BUILD_QUEUE) private readonly queue: Queue,
    // Where an app icon uploaded on the branding page is kept.
    @Optional() private readonly files?: FilesService,
  ) {}

  /**
   * Say what this worker can build, for the API's capabilities answer
   * (build-worker-heartbeat.ts). Never throws: a missed heartbeat only
   * makes the worker look absent for a while.
   */
  async publishHeartbeat(): Promise<void> {
    try {
      const beat = await collectHeartbeat(this.toolchain, { worker: this.workerName });
      await (this.queue as any).client.hset(WORKER_HEARTBEAT_KEY, beat.worker, JSON.stringify(beat));
      // Logged when it changes, not every heartbeat.
      const problems = Object.entries(beat.targets)
        .filter(([, said]) => !said.ready)
        .map(([target, said]) => `${target}: ${said.detail ?? said.reason}`)
        .join('; ');
      if (problems !== this.lastProblems) {
        if (problems) this.logger.warn(`This worker cannot build ${problems}`);
        else this.logger.log('This worker can build every target');
        this.lastProblems = problems;
      }
    } catch (err: any) {
      this.logger.warn(`Could not publish the build worker heartbeat: ${err?.message ?? err}`);
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.heartbeatTimer) return;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    // Gone at once rather than after the freshness window, so the API
    // stops offering builds this pod would have run.
    await (this.queue as any).client?.hdel?.(WORKER_HEARTBEAT_KEY, this.workerName)?.catch?.(() => undefined);
  }

  /**
   * Arm the artifact sweep, and on a dedicated worker the heartbeat.
   *
   * Without the sweep the expiry was enforced on download and nowhere
   * else: links stopped working on schedule while the bytes stayed in
   * storage for ever.
   */
  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === 'test') return;

    if (buildMode() === 'worker') {
      await this.publishHeartbeat();
      this.heartbeatTimer = setInterval(() => void this.publishHeartbeat(), HEARTBEAT_INTERVAL_MS);
      this.heartbeatTimer.unref?.();
    }

    const cron = (process.env.APP_ARTIFACT_SWEEP_CRON || DEFAULT_SWEEP_CRON).trim();

    try {
      // Repeatable jobs are keyed by their repeat options, so a changed
      // cron would otherwise leave the old schedule running alongside.
      for (const repeatable of await this.queue.getRepeatableJobs()) {
        if (repeatable.id === SWEEP_REPEAT_JOB_ID && repeatable.cron !== cron) {
          await this.queue.removeRepeatableByKey(repeatable.key);
        }
      }

      await this.queue.add(
        ARTIFACT_SWEEP_JOB,
        {},
        {
          jobId: SWEEP_REPEAT_JOB_ID,
          repeat: { cron },
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
      this.logger.log(`Artifact sweep scheduled: "${cron}"`);
    } catch (error: any) {
      // Best-effort: a Redis hiccup at bootstrap must not take the API
      // down over housekeeping.
      this.logger.error(`Failed to schedule artifact sweep: ${error.message}`);
    }
  }

  @Process(ARTIFACT_SWEEP_JOB)
  async sweep(): Promise<void> {
    // Two kinds of leftover, one schedule. Expired artifacts are bytes
    // nobody can download any more; stale builds are rows whose worker
    // died holding them, which the panel still shows as in progress.
    const abandoned = await this.builds.failStaleBuilds();
    if (abandoned > 0) this.logger.warn(`Failed ${abandoned} abandoned builds`);

    const removed = await this.builds.sweepExpiredArtifacts();
    if (removed > 0) this.logger.log(`Cleared ${removed} expired build artifacts`);
  }

  @Process()
  async build(job: Job<BuildJob>): Promise<void> {
    const { buildId, macPackaging = 'zip' } = job.data;

    // Unscoped on purpose: this runs from a queue rather than a
    // request, and the id came from a row we wrote.
    const build = await this.builds.findByIdUnscoped(buildId);

    if (!build) {
      this.logger.warn(`Build ${buildId} vanished before it started`);
      return;
    }
    if (build.status !== BuildStatus.QUEUED) {
      // A duplicate delivery. Doing the work twice would overwrite a
      // good artifact with a second copy for no gain.
      this.logger.warn(`Build ${buildId} is ${build.status}, not running it again`);
      return;
    }

    const workDir = join(tmpdir(), `almyty-build-${randomBytes(8).toString('hex')}`);
    let log = '';
    // The identifier electron-builder wrote into the app's Info.plist,
    // so an unsigned macOS app is ad-hoc signed under it even when the
    // channel never set one (the packager falls back to a default).
    let packagedBundleId: string | undefined;

    try {
      await this.builds.markRunning(build);
      await fs.mkdir(workDir, { recursive: true });

      const bunTarget = BUN_TARGETS[build.platform];
      const extension = artifactExtension(build.target, build.platform, macPackaging);
      const outfile = join(workDir, extension ? `app.${extension}` : 'app');

      if (build.target === 'tui') {
        // The entry point is ours, not the customer's: an app is
        // configuration over a client we ship, so no customer-authored
        // code enters this compile.
        //
        // Resolved from configuration rather than as an installed
        // dependency, because the backend does not depend on the chat
        // client and should not: it only ever hands the path to bun.
        const entry = await resolveClientEntry();
        if (!entry) {
          this.logger.error(
            `Terminal build ${build.id}: the terminal client is not on this host. Set APP_BUILD_CLIENT_ENTRY to the built client, or install @almyty/chat.`,
          );
          await this.builds.fail(build, TERMINAL_UNAVAILABLE, log);
          return;
        }

        // Which agent, where, under which channel and name: baked into the
        // binary, so whoever runs it talks to this agent as a visitor with
        // no almyty account and nothing to type.
        const channel = await this.builds.channelFor(build.channelId);
        if (!channel?.agent) {
          await this.builds.fail(build, 'That channel no longer exists.', log);
          return;
        }
        const apiUrl = publicApiUrl();
        if (!apiUrl) {
          await this.builds.fail(
            build,
            'This deployment has no public API address (BASE_URL), so the app would not know where to reach the agent.',
            log,
          );
          return;
        }

        const sources = appEntrySources(terminalAppConfig(channel, apiUrl, build.version), entry);
        await fs.writeFile(join(workDir, 'app-config.mjs'), sources.config);
        await fs.writeFile(join(workDir, 'entry.mjs'), sources.entry);
        await fs.writeFile(join(workDir, BUN_BUILD_SCRIPT), bunBuildScript());

        // Every directory bun writes to is a writable one: the API runs on
        // a read-only root filesystem (build-toolchain prepareBunEnv).
        const bun = await prepareBunEnv(bunTarget, workDir);
        const result = await this.toolchain.run(
          'bun',
          bunCompileArgs(join(workDir, BUN_BUILD_SCRIPT), join(workDir, 'entry.mjs'), bunTarget, outfile),
          { cwd: workDir, env: bun.env },
        );
        log = result.output;
        if (!result.ok) {
          await this.builds.fail(build, result.error ?? 'The build failed.', log);
          return;
        }
      } else {
        const channel = await this.builds.channelFor(build.channelId);
        const packaged = await this.packageDesktop(build, workDir, outfile, {
          bundleId: channel?.configuration?.bundleId,
          customDomain: channel?.configuration?.customDomain,
        });
        log = packaged.log;
        if (!packaged.ok) {
          await this.builds.fail(build, packaged.error!, log);
          return;
        }
        packagedBundleId = packaged.appId;
      }

      const artifact = await fs.readFile(outfile);
      if (artifact.length === 0) {
        await this.builds.fail(build, 'The toolchain produced an empty file.', log);
        return;
      }

      // Signed with the customer's own certificate when the channel
      // names one. `signed` records what the tool actually did rather
      // than what was attempted: an artifact that claims a signature it
      // does not carry is how someone ships a binary the target OS
      // refuses to open.
      const signing = await this.signer.sign({
        channelId: build.channelId,
        platform: build.platform,
        artifactPath: outfile,
        workDir,
        runner: this.toolchain,
        bundleId: packagedBundleId,
      });

      // The tool's own output goes in the log, which stays server side
      // and is the only place a signing failure can be diagnosed from.
      if (signing.log) log = `${log}\n${signing.log}`.trim();
      if (signing.error) log = `${log}\n${signing.error}`.trim();

      // Re-read after signing: the tools rewrite the file in place, and
      // an unsigned macOS app is ad-hoc signed too, so the bytes read
      // before this may be the ones without a complete signature.
      const finished = await fs.readFile(outfile);

      await this.builds.succeed(build, finished, {
        signed: signing.signed,
        // Kept out of `error`, which means the build failed. This one
        // succeeded and is simply not signed, and the operator needs to
        // know which of those it is.
        signingNote: signing.error,
        log,
        macPackaging,
      });
      this.logger.log(
        `Built ${build.target} for ${build.platform} (${finished.length} bytes, ${
          signing.signed ? 'signed' : 'unsigned'
        })`,
      );
    } catch (err: any) {
      // The full text goes to the log, which stays server side. What
      // reaches the operator is one line with host paths removed: a
      // build panel is not the place to publish the layout of the
      // machine the build ran on.
      await this.builds.fail(build, operatorMessage(err), log);
    } finally {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Package the desktop shell as this channel's app.
   *
   * The shell is ours and the same for everyone; what differs is the
   * config written beside it, which names the product and the address
   * it connects to. No customer-authored code is packaged.
   */
  private async packageDesktop(
    build: { channelId: string | null; platform: string; target: string; version: string | null },
    workDir: string,
    outfile: string,
    options: { bundleId?: string; customDomain?: string } = {},
  ): Promise<{ ok: boolean; log: string; error?: string; appId?: string }> {
    const bundleId = options.bundleId ?? '';
    const version = build.version ?? '';
    // Both reach electron-builder's command line and the signer's; checked
    // when the build was requested, and again here where they are used.
    const refused = (bundleId && bundleIdError(bundleId)) || buildVersionError(build.version);
    if (refused) return { ok: false, log: '', error: refused };
    const target = ELECTRON_TARGETS[build.platform];
    if (!target) {
      return { ok: false, log: '', error: `Desktop apps cannot be built for ${build.platform}.` };
    }

    // Same check the capabilities endpoint runs (build-toolchain
    // resolveDesktopShell), so the two cannot disagree about the shell.
    const shell = await resolveDesktopShell();
    if (!shell) {
      // The person who pressed Build cannot set an environment variable;
      // the operator reads what is missing in the server log.
      this.logger.error(
        `Desktop build for channel ${build.channelId}: the desktop shell is not on this host (${DESKTOP_SHELL_ENV} unset or not a copy of packages/desktop-shell).`,
      );
      return { ok: false, log: '', error: DESKTOP_UNAVAILABLE };
    }

    // The Electron release is the one the shell pins, read from the shell
    // itself so the two cannot drift (build-toolchain electronVersionOf).
    let shellPackage: unknown = null;
    try {
      shellPackage = JSON.parse(await fs.readFile(join(shell, 'package.json'), 'utf8'));
    } catch {
      // Unreadable or not JSON: no pin, refused just below.
    }
    const electronVersion = electronVersionOf(shellPackage);
    if (!electronVersion) {
      return {
        ok: false,
        log: '',
        error: 'The desktop shell does not pin an exact Electron release in its package.json.',
      };
    }

    const channel = await this.builds.channelFor(build.channelId);
    if (!channel?.agent) return { ok: false, log: '', error: 'That channel no longer exists.' };
    const slug = channel.slug || 'app';
    const branding = effectiveBranding(channel.agent, channel);

    // The address the agent's web chat already answers on. A desktop app
    // is a window onto it, so the two must agree; computing it from a
    // second setting is how they drift apart.
    const webChat = await this.webChatFor(channel);
    const url = options.customDomain
      ? `https://${options.customDomain}`
      : hostedChatUrl(webChat?.slug || slug);

    const projectDir = join(workDir, 'shell');
    const outputDir = join(workDir, 'out');

    // Named files rather than the whole directory. The shell has its
    // own node_modules and tests on a developer machine, and none of
    // that belongs inside a customer's app.
    await fs.mkdir(join(projectDir, 'src'), { recursive: true });
    await fs.copyFile(join(shell, 'package.json'), join(projectDir, 'package.json'));
    await fs.copyFile(join(shell, 'src', 'main.js'), join(projectDir, 'src', 'main.js'));

    await fs.writeFile(
      join(projectDir, 'src', 'app-config.json'),
      JSON.stringify(
        {
          appName: branding.appName,
          url,
          primaryColor: branding.primaryColor ?? '#1469ec',
          theme: branding.theme ?? 'auto',
        },
        null,
        2,
      ),
    );

    // Without this every customer's app wears the Electron logo, which
    // undoes most of what a branded build is for. Never fatal: a
    // default icon beats no artifact.
    const icon = await writeBrandingIcon(
      branding,
      projectDir,
      this.files ? async (fileId) => (await this.files!.download(fileId, channel.organizationId)).buffer : null,
    );

    // The identifier the operator set on this channel, because it is
    // theirs and has to match what they registered with Apple or
    // Microsoft. Only fall back when they have not set one.
    const appId = bundleId || this.bundleIdFor(slug);
    const args = electronBuilderArgs({
      platformId: build.platform,
      projectDir,
      outputDir,
      productName: branding.appName,
      appId,
      version: version || '1.0.0',
      executableName: safeExecutableName(slug),
      electronVersion,
    });

    // The shell's lockfile-installed electron-builder, or the pinned
    // release through npx; never whatever npm calls latest today.
    const command = await electronBuilderCommand(shell, args!);
    const result = await this.toolchain.run(command.tool, command.args, { cwd: projectDir });
    if (!result.ok) {
      // The tool's own words, with host paths, stay in the server log and
      // the build's log column; the page says what happened.
      this.logger.error(
        `Desktop build for channel ${build.channelId} failed: ${result.error}\n${result.output.slice(-2000)}`,
      );
      return { ok: false, log: result.output, error: 'Packaging the desktop app failed.' };
    }

    if (icon.reason) this.logger.log(`Desktop build for channel ${build.channelId}: ${icon.reason}`);

    // electron-builder names the file after the product and version, so
    // the one artifact in the output directory is found rather than
    // guessed at.
    const produced = await this.findArtifact(outputDir, target.format);
    if (!produced) {
      return {
        ok: false,
        log: result.output,
        error: 'Packaging finished without producing an installable file.',
      };
    }

    await fs.rename(produced, outfile);
    return { ok: true, log: result.output, appId };
  }

  /** The one packaged file, ignoring the working files beside it. */
  private async findArtifact(outputDir: string, format: string): Promise<string | null> {
    const entries = await fs.readdir(outputDir, { withFileTypes: true }).catch(() => []);
    const match = entries.find(
      (entry) =>
        entry.isFile() &&
        (entry.name.endsWith(`.${format}`) ||
          entry.name.endsWith('.exe') ||
          entry.name.endsWith('.AppImage')),
    );
    return match ? join(outputDir, match.name) : null;
  }

  /**
   * The web chat a desktop app opens: the one the channel names
   * (`webChatChannelId`), else the agent's first web chat.
   */
  private async webChatFor(channel: { agentId: string; configuration?: Record<string, any> | null }) {
    const chats = await this.builds.webChatsOf(channel.agentId);
    const named = channel.configuration?.webChatChannelId;
    return chats.find((c) => c.id === named) ?? chats[0] ?? null;
  }

  /** A bundle identifier every packager will accept; the same default a new channel starts with. */
  private bundleIdFor(slug: string): string {
    return defaultBundleId(slug);
  }
}
