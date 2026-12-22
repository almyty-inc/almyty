import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync, chmodSync } from 'fs';
import { homedir, hostname } from 'os';
import { join } from 'path';

import { resolveCredentialsOrExit } from '@almyty/client';

import { ResolvedConfig, RunnerConfig } from './types.js';
import { DEFAULT_BINARY_PROBE_LIST, describeIsolationPosture, loadConfig, runnerNameFromHostname } from './config.js';
import { baseRuntimeInfo, detectRuntimeInfo, RUNNER_VERSION } from './runtime-info.js';
import { createDefaultAdapterFactory, ProcessManager } from './process-manager.js';
import { StreamableClient, envelope } from './streamable-client.js';
import { WorkerEnvelope, RequestPayload, ResponsePayload, HeartbeatPayload, WORKER_ERROR_CODES } from './protocol.js';
import { dispatchHandler, HandlerContext } from './handlers.js';
import { CodingSessionManager } from './coding-sessions.js';
import { OrderedSender } from './ordered-sender.js';
import { WorkspaceReclaimer } from './workspace-reclaimer.js';
import { enroll, EnrollmentError, readEnrollSettings, RunnerCredential } from './enroll.js';
import { parseAllowBinaries, withAllowBinaries } from './policy.js';
import { gitAuthForShell, prepareHostedWorkspace, shellStartDir } from './hosted-setup.js';
import { ModelToken, readModelAccess, startModelProxy } from './model-proxy.js';

// An override keeps independent local test/demo daemons away from the user's runner.
const STATE_DIR = process.env.ALMYTY_RUNNER_STATE_DIR || join(homedir(), '.almyty', 'runner');
const PID_FILE = join(STATE_DIR, 'daemon.pid');
const STATUS_FILE = join(STATE_DIR, 'status.json');
const HEARTBEAT_INTERVAL_MS = 30_000;
/** Backoff between session re-establish attempts after a 404 session-lost. */
const SESSION_LOST_BACKOFF_MS = [500, 1_000, 2_000, 5_000, 10_000];
/** Consecutive session-lost failures tolerated before exiting fatal. */
const MAX_SESSION_LOST_STREAK = 8;

export interface DaemonStatus {
  pid: number;
  startedAt: string;
  runnerName: string;
  backendUrl: string;
  runnerId: string | null;
  sessionId: string | null;
  inUseProcesses: number;
  connectionState: 'connecting' | 'online' | 'reconnecting' | 'fatal';
}

export interface EnrolledStartOptions {
  /** --url: overrides ALMYTY_API_URL. */
  url?: string;
  /** Defaults to process.env; the token variables are removed from it once read. */
  env?: Record<string, string | undefined>;
  /** Test injection. */
  fetch?: typeof globalThis.fetch;
  /** How a fatal credential problem ends the process. Defaults to process.exit. */
  exit?: (code: number) => void;
  /** Tests leave the process's signal handlers alone. */
  installSignals?: boolean;
  /** Test injection for the first-start workspace setup. */
  prepare?: typeof prepareHostedWorkspace;
  /** Test injection for the runtime probe that runs once the runner is online. */
  detect?: typeof detectRuntimeInfo;
}

interface ConnectOptions {
  backendUrl: string;
  token: string | (() => string);
  organizationId?: string;
  streamPath?: string;
  /** The config the backend applied; sizes the process manager. */
  effective: RunnerConfig;
  fetch?: typeof globalThis.fetch;
  installSignals: boolean;
}

/**
 * The error `runner start` prints when registration is refused. A 401
 * "not scoped to the requested organization" means the saved login key
 * belongs to a different organization than the one this runner asked for
 * (a key minted before logins were scoped, or an --org / ALMYTY_ORG_ID
 * override). The raw server text alone gave no way forward.
 */
export function registerFailureMessage(status: number, body: string, organizationId?: string): string {
  const base = `register failed: ${status} ${body}`;
  if (status === 401 && /not scoped to the requested organization/i.test(body)) {
    return `${base}\nThe saved login is for a different organization than ${organizationId ?? 'the one requested'}. ` +
      'Run `almyty login` again and pick the organization this runner should join.';
  }
  return base;
}

/**
 * Runner daemon. Responsibilities, in order:
 *
 *   1. Resolve config (defaults <- files <- env <- flags).
 *   2. Resolve credentials (env <- ~/.almyty/credentials.json).
 *   3. Detect runtime info + probe binaries.
 *   4. POST /runners/register with the snapshot.
 *   5. Open the Streamable HTTP stream and start dispatching incoming
 *      envelopes to handlers.
 *   6. Heartbeat every 30s, and reconcile workspaces against the set
 *      of still-active ones the backend returns in each ack — killing
 *      processes for workspaces that have been released or expired.
 *   7. On SIGTERM / SIGINT: send a final shutdown envelope, wait
 *      briefly for in-flight responses, then exit.
 *
 * The daemon writes its PID and a status snapshot to ~/.almyty/runner/
 * so `almyty runner status` and `almyty runner stop` can find it.
 */
export class RunnerDaemon {
  private resolved: ResolvedConfig | null = null;
  private client: StreamableClient | null = null;
  private processes: ProcessManager | null = null;
  private coding: CodingSessionManager | null = null;
  /** Sends coding output in order, one POST at a time (see connect()). */
  private codingSender: OrderedSender | null = null;
  private reclaimer: WorkspaceReclaimer | null = null;
  private runnerId: string | null = null;
  /** Where shell.exec starts when a call names no cwd (enroll mode: the checkout). */
  private shellCwd: string | undefined;
  /** Variables every shell.exec gets beneath its own (hosted-setup.ts gitAuthForShell). */
  private shellEnv: Record<string, string> = {};
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private status: DaemonStatus | null = null;
  /** A hosted runner's renewable credential (enroll mode only). */
  private credential: RunnerCredential | null = null;
  /** The pod model token and the loopback proxy that serves it (enroll mode). */
  private modelToken: ModelToken | null = null;
  private closeModelProxy: (() => Promise<void>) | null = null;
  /** Guards against overlapping re-establish attempts. */
  private reestablishing = false;
  /** Consecutive failed re-establish attempts; bounds the retry loop. */
  private sessionLostStreak = 0;
  /** The finished runtime report (enroll mode); tests await it. */
  runtimeReport: Promise<void> | null = null;

  /**
   * Bootstraps the daemon. Returns when the runner has registered and
   * the stream is open. Errors here exit the process; caller is the
   * CLI's `start` command, which doesn't try to recover from a failed
   * register/connect — just prints and dies.
   */
  async start(flags: Partial<ResolvedConfig> & { configPath?: string }): Promise<void> {
    const credentials = resolveCredentialsOrExit();
    const resolved = loadConfig({ flags, credentials });
    this.resolved = resolved;

    const backendUrl = resolved.backendUrl || credentials.url;

    process.stdout.write(`almyty-runner v${RUNNER_VERSION} starting\n`);
    process.stdout.write(`name=${resolved.name} url=${backendUrl}\n`);
    // Say what this runner will let the backend do on this machine, at
    // the top of the log rather than in a config file nobody opened. A
    // config that refuses everything says so here too, instead of
    // registering happily and denying each command later.
    process.stdout.write(`${describeIsolationPosture(resolved.config)}\n`);

    // Detect runtime info before anything else; if a probe hangs (e.g.
    // a misbehaving node-pty install) we want to fail fast here rather
    // than after registration has succeeded. Said before it starts, so a
    // slow probe reads as probing in the log, not as a runner that went
    // quiet after "starting".
    process.stdout.write(`probing ${resolved.binaryProbeList.length} binaries on PATH\n`);
    const probeStarted = Date.now();
    const runtime = await detectRuntimeInfo({ binaries: resolved.binaryProbeList });
    process.stdout.write(`detected ${Object.values(runtime.binaries).filter(v => v).length}/${resolved.binaryProbeList.length} binaries on PATH in ${Date.now() - probeStarted}ms\n`);

    // Register over the existing REST endpoint (POST /runners/register).
    // Streamable HTTP isn't used for registration itself — registration
    // is a one-shot HTTP exchange that returns the runner row plus the
    // effective config, which we use to confirm what limits the backend
    // applied. After registration we switch to Streamable HTTP for the
    // long-lived connection.
    // Who this runner belongs to is decided by the backend from the
    // bearer token (the user who ran `almyty-auth login`), never from
    // anything in this body: the name is a label. X-Organization-Id picks
    // among that user's organizations and is refused for any other.
    const regResp = await fetch(`${backendUrl}/runners/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${credentials.token}`,
        ...(resolved.organizationId ? { 'X-Organization-Id': resolved.organizationId } : {}),
      },
      body: JSON.stringify({
        ...(resolved.explicitName ? { name: resolved.name } : {}),
        labels: resolved.labels,
        runtimeInfo: runtime,
        config: resolved.config,
      }),
    });
    if (!regResp.ok) {
      const text = await regResp.text();
      throw new Error(registerFailureMessage(regResp.status, text, resolved.organizationId));
    }
    const regBody = await regResp.json() as { data: { runner: { id: string; name: string }; effectiveConfig: typeof resolved.config } };
    this.runnerId = regBody.data.runner.id;
    resolved.name = regBody.data.runner.name;
    process.stdout.write(`registered as ${this.runnerId}\n`);

    // The process manager takes the effective config (backend may have
    // constrained max_concurrent below what we requested).
    await this.connect({
      backendUrl,
      token: credentials.token,
      organizationId: resolved.organizationId,
      effective: regBody.data.effectiveConfig,
      installSignals: true,
    });
  }

  /**
   * Enroll mode, for a runner inside a hosted pod (enroll.ts). Trades the
   * pod's single-use enrollment token for a runner credential, sets the
   * workspace up on its first start (hosted-setup.ts), and then holds the
   * hosted stream like any runner holds its own. Throws EnrollmentError
   * when enrollment fails; the CLI exits non-zero and Kubernetes restarts
   * the container.
   */
  async startEnrolled(opts: EnrolledStartOptions = {}): Promise<void> {
    const env = opts.env ?? process.env;
    const fetchImpl = opts.fetch ?? globalThis.fetch;
    const exit = opts.exit ?? ((code: number) => process.exit(code));
    const settings = readEnrollSettings(env, { url: opts.url });
    // Out of the environment before anything is started, like the
    // enrollment token: the coding CLIs reach models through the proxy.
    const modelAccess = readModelAccess(env);
    // Read before the token is spent: a list the runner cannot read stops
    // it here (exit 1, the pod restarts) rather than running unrestricted.
    let allowBinaries: string[] | undefined;
    try {
      allowBinaries = parseAllowBinaries(env.ALMYTY_ALLOW_BINARIES);
    } catch (err: any) {
      throw new EnrollmentError(err.message);
    }

    const startedAt = Date.now();
    process.stdout.write(`almyty-runner v${RUNNER_VERSION} starting in enroll mode\n`);
    process.stdout.write(`url=${settings.backendUrl}\n`);
    // Enroll with the machine's basics only. Probing every binary and
    // coding CLI took ~16 s on a one-CPU hosted pod and held the machine
    // offline the whole time; it runs once the runner is online instead
    // (reportRuntime). The allowlist is not affected: policy.ts checks
    // each command against it, probe or no probe.
    const enrolled = await enroll(settings, { runtimeInfo: baseRuntimeInfo() }, fetchImpl);
    // Spent either way; nothing else needs it.
    settings.token = '';
    this.runnerId = enrolled.runnerId;
    process.stdout.write(`enrolled as ${enrolled.runnerId} ${Date.now() - startedAt}ms after start; credential valid until ${enrolled.expiresAt.toISOString()}\n`);

    this.credential = new RunnerCredential({
      backendUrl: settings.backendUrl,
      renewPath: enrolled.renewPath,
      credential: enrolled.credential,
      expiresAt: enrolled.expiresAt,
      fetch: fetchImpl,
      log: (line) => process.stdout.write(`${line}\n`),
      onFatal: (reason) => {
        process.stderr.write(`${reason}; exiting\n`);
        this.updateState({ connectionState: 'fatal' });
        void this.shutdown().finally(() => exit(1));
      },
    });
    this.credential.start();

    // The pod model token: served to the coding CLIs through the loopback
    // model proxy and renewed while the pod runs (model-proxy.ts). A proxy
    // that cannot listen leaves the CLIs without models, not the runner down.
    if (modelAccess) {
      this.modelToken = new ModelToken({
        backendUrl: settings.backendUrl,
        renewPath: modelAccess.renewPath,
        token: modelAccess.token,
        expiresAt: modelAccess.expiresAt,
        fetch: fetchImpl,
        log: (line) => process.stdout.write(`${line}\n`),
      });
      this.modelToken.start();
      try {
        const proxy = await startModelProxy({
          backendUrl: settings.backendUrl,
          port: modelAccess.port,
          token: () => this.modelToken?.current() ?? '',
          log: (line) => process.stdout.write(`${line}\n`),
        });
        this.closeModelProxy = proxy.close;
        process.stdout.write(`model proxy listening on 127.0.0.1:${proxy.port}\n`);
      } catch (err: any) {
        process.stderr.write(`model proxy could not listen on 127.0.0.1:${modelAccess.port}: ${err?.code ?? err?.message ?? err}\n`);
      }
    }

    // The pod is the sandbox: the backend decides the policy (host
    // isolation, cwd limited to the workspace volume), narrowed by the
    // environment's binary allowlist when it has one.
    const config = withAllowBinaries(enrolled.effectiveConfig, allowBinaries);
    process.stdout.write(`${describeIsolationPosture(config)}\n`);

    // Before the stream opens, so the machine reports ready only once its
    // checkout and setup are in place. The credential renews meanwhile.
    const prepared = await (opts.prepare ?? prepareHostedWorkspace)({ env });
    // The shell starts in the checkout, where an agent's relative paths
    // are meant to land, not in the volume root above it.
    this.shellCwd = shellStartDir(env, prepared);
    // git push and fetch to the repository's host use its credential, as the clone did.
    this.shellEnv = gitAuthForShell(env);

    this.resolved = {
      name: runnerNameFromHostname(hostname()) || 'hosted-runner',
      labels: {},
      config,
      binaryProbeList: DEFAULT_BINARY_PROBE_LIST,
      backendUrl: settings.backendUrl,
    };
    await this.connect({
      backendUrl: settings.backendUrl,
      token: () => this.credential?.current() ?? '',
      streamPath: enrolled.streamPath,
      effective: config,
      fetch: opts.fetch,
      installSignals: opts.installSignals ?? true,
    });
    process.stdout.write(`online ${Date.now() - startedAt}ms after start\n`);

    // Now that the machine is online, find out which binaries it has and
    // tell the backend. Nothing waits on it: the policy above is enforced
    // on every command whether or not the probe has finished, and
    // `coding.list` / `runner.info` probe afresh when asked.
    this.runtimeReport = this.reportRuntime(opts.detect ?? detectRuntimeInfo);
  }

  /**
   * Probe the binaries and coding CLIs, and send the snapshot as a
   * `runner.runtime` event; the backend stores it on the runner row the
   * enrollment created with only the machine's basics. A failed probe or
   * send is logged, never fatal.
   */
  private async reportRuntime(detect: typeof detectRuntimeInfo): Promise<void> {
    const t0 = Date.now();
    try {
      const runtime = await detect({ binaries: DEFAULT_BINARY_PROBE_LIST });
      process.stdout.write(`detected ${Object.values(runtime.binaries).filter(v => v).length}/${DEFAULT_BINARY_PROBE_LIST.length} binaries on PATH in ${Date.now() - t0}ms\n`);
      if (!this.client) return;
      await this.client.send(envelope('event', { kind: 'runner.runtime', runnerId: this.runnerId, runtimeInfo: runtime }));
    } catch (err: any) {
      process.stderr.write(`runtime report failed: ${err?.message ?? err}\n`);
    }
  }

  /** Stop heartbeats, renewal and the stream; tell the backend it is draining. */
  async shutdown(): Promise<void> {
    await this.gracefulShutdown();
  }

  /**
   * Everything after the runner knows who it is: the process manager,
   * the stream, the heartbeat loop and the state file. Shared by the
   * login path and enroll mode.
   */
  private async connect(o: ConnectOptions): Promise<void> {
    const resolved = this.resolved!;
    this.processes = new ProcessManager(createDefaultAdapterFactory(), o.effective.maxConcurrent);
    // Coding-session registry for the chat bridge. Output events are sent
    // through the same streamable client the heartbeats ride; the client is
    // captured lazily so construction order doesn't matter. They go through
    // one ordered sender: one POST at a time, each after the backend has
    // recorded the one before, retried on a failure that can pass. Firing
    // them concurrently let two chunks land on two pods and be recorded in
    // the wrong order.
    this.codingSender = new OrderedSender({
      send: (env) => (this.client ? this.client.send(env) : Promise.reject(new Error('not connected'))),
      onDrop: (env, err: any) => {
        const kind = (env.payload as { kind?: string } | undefined)?.kind ?? env.type;
        process.stderr.write(`coding event ${kind} not delivered: ${err?.message ?? err}\n`);
      },
    });
    const codingSender = this.codingSender;
    this.coding = new CodingSessionManager(this.processes, (payload) => {
      codingSender.enqueue(envelope('event', payload));
    });
    // Workspace cleanup. Each heartbeat ack carries the set of
    // workspaces the backend still lists as active; anything this
    // machine is still hosting outside that set gets its processes
    // killed. Reclaims are announced on stdout, not silently: these are
    // the user's own processes on the user's own machine.
    this.reclaimer = new WorkspaceReclaimer(this.processes, {
      info: (line) => process.stdout.write(`${line}\n`),
      warn: (line) => process.stderr.write(`${line}\n`),
    });

    // Open the Streamable HTTP stream.
    this.client = new StreamableClient({
      baseUrl: o.backendUrl,
      token: o.token,
      organizationId: o.organizationId,
      streamPath: o.streamPath,
      fetch: o.fetch,
    });
    this.wireClient();

    // First POST mints the session id; send a hello envelope so the
    // backend's worker stream (WorkerStreamTransport) assigns one.
    await this.client.send(envelope('event', { kind: 'runner.hello', runnerId: this.runnerId }));
    await this.client.startStream();

    // Heartbeat loop. This timer is deliberately REF'd: it is the daemon's
    // keep-alive. The GET command stream can briefly drop (e.g. a reconnect
    // after a wrong-replica 404), and during that gap the fetch handle is
    // gone; if the heartbeat timer were unref'd, the event loop would drain
    // and the process would exit(0) BEFORE the first heartbeat ever fired —
    // so the runner could never report online. Keeping it ref'd holds the
    // process up across stream gaps; SIGINT/SIGTERM clears it for a clean exit.
    this.heartbeatTimer = setInterval(() => this.heartbeat().catch(err => {
      process.stderr.write(`heartbeat failed: ${err.message}\n`);
    }), HEARTBEAT_INTERVAL_MS);
    // Send one immediately so the runner reports online within seconds rather
    // than waiting a full interval for the first beat.
    void this.heartbeat().catch(err => {
      process.stderr.write(`initial heartbeat failed: ${err.message}\n`);
    });

    if (o.installSignals) this.installSignalHandlers();
    this.writeState({
      pid: process.pid,
      startedAt: new Date().toISOString(),
      runnerName: resolved.name,
      backendUrl: o.backendUrl,
      runnerId: this.runnerId,
      sessionId: this.client.getSessionId(),
      inUseProcesses: 0,
      connectionState: 'online',
    });
    process.stdout.write(`runner online; press ctrl-c to exit\n`);
  }

  /**
   * Exit signal flow. On the first SIGINT/SIGTERM, transition to
   * draining and inform the backend; on the second, hard exit.
   */
  private installSignalHandlers(): void {
    let drainingSent = false;
    const handle = (sig: string) => {
      if (drainingSent) {
        process.stderr.write(`\nsecond ${sig}; force exit\n`);
        process.exit(1);
      }
      drainingSent = true;
      process.stderr.write(`\n${sig} received; draining...\n`);
      this.gracefulShutdown().finally(() => process.exit(0));
    };
    process.on('SIGINT', () => handle('SIGINT'));
    process.on('SIGTERM', () => handle('SIGTERM'));
  }

  private async gracefulShutdown(): Promise<void> {
    try {
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
      this.credential?.stop();
      this.modelToken?.stop();
      await this.closeModelProxy?.().catch(() => undefined);
      this.closeModelProxy = null;
      if (this.codingSender) {
        // Let queued output reach the backend first, for a moment at most.
        await Promise.race([this.codingSender.idle(), new Promise((r) => setTimeout(r, 2_000).unref?.())]);
        this.codingSender.stop();
      }
      if (this.client) {
        await this.client.send(envelope('event', { kind: 'runner.draining' })).catch(() => {});
        this.client.stop();
      }
      this.deleteState();
    } catch (err: any) {
      process.stderr.write(`shutdown error: ${err.message}\n`);
    }
  }

  private wireClient(): void {
    if (!this.client) return;
    this.client.on('envelope', (env: WorkerEnvelope) => {
      if (env.type === 'request') {
        this.handleRequest(env as WorkerEnvelope<RequestPayload>).catch(err => {
          process.stderr.write(`request handling error: ${err.message}\n`);
        });
        return;
      }
      if (env.type === 'heartbeat') {
        // Heartbeat ack: carries the workspaces the backend still lists
        // as active. Everything about the decision to kill (including
        // deciding not to) lives in the reclaimer.
        void this.reclaimer?.onAck(env).catch(err => {
          process.stderr.write(`workspace reconcile failed: ${err?.message ?? err}\n`);
        });
        return;
      }
      // Other server-side event envelopes are observational.
    });
    this.client.on('reconnect', info => {
      process.stderr.write(`reconnecting (attempt ${info.attempt}, delay ${info.delayMs}ms): ${info.reason}\n`);
      this.updateState({ connectionState: 'reconnecting' });
    });
    this.client.on('open', () => {
      this.updateState({ connectionState: 'online', sessionId: this.client?.getSessionId() ?? null });
    });
    this.client.on('stream-error', (err: any) => {
      process.stderr.write(`stream error: ${err?.message ?? err}\n`);
    });
    this.client.on('session-lost', () => {
      // The backend forgot our session (404 UNKNOWN_SESSION). The common
      // cause is a multi-replica backend with pod-local streamable sessions:
      // our mint-POST landed on one pod and the GET stream load-balanced to
      // another that never saw the session. Exiting here was too fragile —
      // a single wrong-replica hit killed the runner permanently. Instead,
      // re-establish a fresh session (re-mint + reopen the stream). The
      // client already cleared its session id, so the next send mints a new
      // one; with backoff this lands on a consistent pod and stays online.
      void this.reestablishSession();
    });
  }

  private async handleRequest(req: WorkerEnvelope<RequestPayload>): Promise<void> {
    // Trust model: inbound requests are trusted at the CHANNEL level. The
    // runner authenticates itself to the backend at registration, the
    // command stream rides the resulting authenticated session, and the
    // backend URL is required to be https for any non-loopback host (see
    // config.ts), which closes the MITM / stream-injection vectors. We do
    // NOT additionally verify a per-request signature here — that would
    // defend against a *compromised backend* and needs a coordinated
    // backend signing scheme (tracked separately). Each command is still
    // gated by the execution policy (isolation/deny/cwd/env) before it runs.
    if (!this.processes || !this.client || !this.resolved) return;
    const ctx: HandlerContext = {
      processes: this.processes,
      runnerName: this.resolved.name,
      labels: this.resolved.labels,
      maxConcurrent: this.resolved.config.maxConcurrent,
      config: this.resolved.config,
      coding: this.coding ?? undefined,
      defaultShellCwd: this.shellCwd,
      shellEnv: this.shellEnv,
    };
    const response: ResponsePayload = await dispatchHandler(ctx, req.payload);
    await this.client.send(envelope('response', response, req.id));
  }

  private async heartbeat(): Promise<void> {
    if (!this.client || !this.processes) return;
    const inUse = this.processes.inUse();
    const env = envelope<HeartbeatPayload>('heartbeat', { ts: Date.now(), inUse });
    // Remember the beat before it goes out: the backend can answer
    // faster than the await resolves, and an ack we cannot correlate to
    // a heartbeat we sent is ignored.
    this.reclaimer?.noteSent(env.id, Date.now());
    await this.client.send(env);
    this.updateState({ inUseProcesses: inUse });
  }

  /**
   * Re-establish the command stream after a session-lost (404). Re-mints a
   * session (hello envelope) and reopens the GET stream, with backoff. Only
   * gives up — exiting fatal — after MAX_SESSION_LOST_STREAK consecutive
   * failures, so a transient wrong-replica hit recovers transparently while a
   * genuinely-down backend still terminates rather than spinning forever.
   */
  private async reestablishSession(): Promise<void> {
    if (this.reestablishing || !this.client) return;
    this.reestablishing = true;
    this.updateState({ connectionState: 'reconnecting' });
    try {
      this.sessionLostStreak++;
      if (this.sessionLostStreak > MAX_SESSION_LOST_STREAK) {
        process.stderr.write(
          `backend session lost ${this.sessionLostStreak}x in a row; giving up\n`,
        );
        this.updateState({ connectionState: 'fatal' });
        process.exit(2);
      }
      const delay = SESSION_LOST_BACKOFF_MS[
        Math.min(this.sessionLostStreak - 1, SESSION_LOST_BACKOFF_MS.length - 1)
      ];
      process.stderr.write(
        `backend session lost; re-establishing in ${delay}ms (attempt ${this.sessionLostStreak})\n`,
      );
      await new Promise(r => setTimeout(r, delay));
      // Re-mint a session (client already cleared the stale id) and reopen.
      await this.client.send(envelope('event', { kind: 'runner.hello', runnerId: this.runnerId }));
      await this.client.startStream();
      // The stream's 'open' event resets connectionState to 'online'; a clean
      // reopen means the streak is broken.
      this.sessionLostStreak = 0;
      this.updateState({ connectionState: 'online', sessionId: this.client.getSessionId() });
      process.stdout.write('backend session re-established\n');
    } catch (err: any) {
      process.stderr.write(`re-establish failed: ${err?.message ?? err}\n`);
      // Retry: openStream/send failures schedule the client's own reconnect,
      // and another session-lost will re-enter here; release the guard so it can.
    } finally {
      this.reestablishing = false;
    }
  }

  private writeState(s: DaemonStatus): void {
    // status.json holds the sessionId (bearer-equivalent for the command
    // channel) — keep the dir and file owner-only.
    mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    try { chmodSync(STATE_DIR, 0o700); } catch { /* best-effort */ }
    writeFileSync(PID_FILE, String(s.pid));
    writeFileSync(STATUS_FILE, JSON.stringify(s, null, 2), { mode: 0o600 });
    try { chmodSync(STATUS_FILE, 0o600); } catch { /* best-effort */ }
    this.status = s;
  }

  private updateState(patch: Partial<DaemonStatus>): void {
    if (!this.status) return;
    this.status = { ...this.status, ...patch };
    try {
      writeFileSync(STATUS_FILE, JSON.stringify(this.status, null, 2));
    } catch { /* */ }
  }

  private deleteState(): void {
    try { unlinkSync(PID_FILE); } catch { /* */ }
    try { unlinkSync(STATUS_FILE); } catch { /* */ }
  }
}

// ── status / stop helpers (used by CLI subcommands) ─────────────────

export function readStatus(): DaemonStatus | null {
  try {
    if (!existsSync(STATUS_FILE)) return null;
    const raw = readFileSync(STATUS_FILE, 'utf-8');
    const status = JSON.parse(raw) as DaemonStatus;
    if (!isAlive(status.pid)) {
      // Stale state file: PID's gone.
      try { unlinkSync(STATUS_FILE); } catch { /* */ }
      try { unlinkSync(PID_FILE); } catch { /* */ }
      return null;
    }
    return status;
  } catch {
    return null;
  }
}

export function stopDaemon(): boolean {
  const status = readStatus();
  if (!status) return false;
  try {
    process.kill(status.pid, 'SIGTERM');
    return true;
  } catch {
    return false;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
