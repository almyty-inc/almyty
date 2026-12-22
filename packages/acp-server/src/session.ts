/**
 * Session manager for the ACP server.
 *
 * Maps ACP session IDs to almyty agent state: agent ID, agent mode
 * (workflow/autonomous), the editor's working directory, conversation
 * context, active run tracking, and what the editor has always allowed.
 *
 * A session is kept on disk too (SessionStore), with its transcript, so an
 * editor can list it and load it again after a restart (`session/list`,
 * `session/load`): the transcript is what `session/load` replays.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** One line of a session's history, as `session/load` replays it. */
export interface TranscriptEntry {
  role: 'user' | 'agent';
  text: string;
}

/** What a session keeps across restarts. */
export interface StoredSession {
  id: string;
  agentId: string;
  mode: 'workflow' | 'autonomous';
  cwd: string;
  title?: string;
  conversationId?: string;
  /** ISO 8601. */
  updatedAt: string;
  transcript: TranscriptEntry[];
}

/** Persisted state for one ACP session. */
export interface Session {
  /** ACP session ID (UUID). */
  id: string;
  /** almyty agent ID this session is bound to. */
  agentId: string;
  /** Agent execution mode. */
  mode: 'workflow' | 'autonomous';
  /** The editor's working directory: an absolute path. Editor tools stay inside it. */
  cwd: string;
  /** The first thing asked, for session lists. */
  title?: string;
  /** Conversation ID for autonomous multi-turn sessions. */
  conversationId?: string;
  /** Currently in-flight run ID (for cancellation). */
  activeRunId?: string;
  /** AbortController for the active streaming request. */
  abortController?: AbortController;
  /** Timestamp of last activity (epoch ms). */
  lastActivity: number;
  /** User-requested session mode (e.g. "plan", "code"). Stored but not enforced. */
  userMode?: string;
  /** Editor tool kinds the user chose "Always allow" for, in this session. */
  alwaysAllowed: Set<string>;
  /** The session's history. */
  transcript: TranscriptEntry[];
}

/** How many sessions the store keeps (most recent first), and how much of each. */
const MAX_STORED_SESSIONS = 50;
const MAX_TRANSCRIPT_ENTRIES = 200;
const MAX_ENTRY_CHARS = 20_000;

/** The file sessions are kept in: ALMYTY_ACP_SESSIONS_FILE, else ~/.almyty/acp-sessions.json. */
export function defaultSessionsFile(): string {
  return process.env.ALMYTY_ACP_SESSIONS_FILE || join(homedir(), '.almyty', 'acp-sessions.json');
}

/** Sessions on disk. A file that cannot be read is an empty store, never an error. */
export class SessionStore {
  constructor(private readonly file: string = defaultSessionsFile()) {}

  read(): StoredSession[] {
    try {
      if (!existsSync(this.file)) return [];
      const parsed = JSON.parse(readFileSync(this.file, 'utf-8'));
      return Array.isArray(parsed?.sessions) ? parsed.sessions.filter((s: any) => s && typeof s.id === 'string') : [];
    } catch {
      return [];
    }
  }

  get(id: string): StoredSession | undefined {
    return this.read().find((s) => s.id === id);
  }

  save(session: StoredSession): void {
    try {
      const others = this.read().filter((s) => s.id !== session.id);
      const sessions = [session, ...others]
        .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
        .slice(0, MAX_STORED_SESSIONS);
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ sessions }), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (err) {
      process.stderr.write(`[acp] Could not save session ${session.id}: ${err}\n`);
    }
  }
}

export class SessionManager {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly store?: SessionStore) {}

  /**
   * Create a new session bound to the given agent.
   */
  create(agentId: string, mode: 'workflow' | 'autonomous', cwd: string = process.cwd()): Session {
    const session: Session = {
      id: randomUUID(),
      agentId,
      mode,
      cwd,
      lastActivity: Date.now(),
      alwaysAllowed: new Set(),
      transcript: [],
    };
    this.sessions.set(session.id, session);
    this.persist(session.id);
    return session;
  }

  /**
   * Look up a live session by ID. Returns undefined if not found.
   */
  get(sessionId: string): Session | undefined {
    return this.sessions.get(sessionId);
  }

  /**
   * A session by ID, live or from the store (which makes it live again).
   * `cwd`, when given, is where the editor opens it now.
   */
  load(sessionId: string, cwd?: string): Session | undefined {
    const live = this.sessions.get(sessionId);
    if (live) {
      if (cwd) live.cwd = cwd;
      return live;
    }
    const stored = this.store?.get(sessionId);
    if (!stored) return undefined;
    const session: Session = {
      id: stored.id,
      agentId: stored.agentId,
      mode: stored.mode,
      cwd: cwd || stored.cwd,
      title: stored.title,
      conversationId: stored.conversationId,
      lastActivity: Date.parse(stored.updatedAt) || Date.now(),
      alwaysAllowed: new Set(),
      transcript: Array.isArray(stored.transcript) ? stored.transcript : [],
    };
    this.sessions.set(session.id, session);
    return session;
  }

  /**
   * List all active sessions.
   */
  list(): Session[] {
    return Array.from(this.sessions.values());
  }

  /**
   * Every session an editor can load: the live ones and the stored ones,
   * most recently used first, only those in `cwd` when it is given.
   */
  listAll(cwd?: string): Array<{ id: string; agentId: string; mode: string; cwd: string; title?: string; updatedAt: string }> {
    const byId = new Map<string, { id: string; agentId: string; mode: string; cwd: string; title?: string; updatedAt: string }>();
    for (const s of this.store?.read() ?? []) {
      byId.set(s.id, { id: s.id, agentId: s.agentId, mode: s.mode, cwd: s.cwd, title: s.title, updatedAt: s.updatedAt });
    }
    for (const s of this.sessions.values()) {
      byId.set(s.id, { id: s.id, agentId: s.agentId, mode: s.mode, cwd: s.cwd, title: s.title, updatedAt: new Date(s.lastActivity).toISOString() });
    }
    return [...byId.values()]
      .filter((s) => !cwd || s.cwd === cwd)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /**
   * Update fields on an existing session.
   */
  update(
    sessionId: string,
    patch: Partial<Pick<Session, 'agentId' | 'mode' | 'conversationId' | 'activeRunId' | 'abortController' | 'userMode' | 'title' | 'cwd'>>,
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    Object.assign(session, patch);
    session.lastActivity = Date.now();
    if ('agentId' in patch || 'conversationId' in patch || 'title' in patch || 'cwd' in patch || 'mode' in patch) this.persist(sessionId);
  }

  /** Add a line to the session's history (and the store). Empty text is not kept. */
  record(sessionId: string, role: TranscriptEntry['role'], text: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || !text) return;
    const clipped = text.length > MAX_ENTRY_CHARS ? `${text.slice(0, MAX_ENTRY_CHARS - 1)}…` : text;
    session.transcript.push({ role, text: clipped });
    if (session.transcript.length > MAX_TRANSCRIPT_ENTRIES) {
      session.transcript.splice(0, session.transcript.length - MAX_TRANSCRIPT_ENTRIES);
    }
    if (role === 'user' && !session.title) session.title = clipped.split('\n')[0].slice(0, 80);
    session.lastActivity = Date.now();
    this.persist(sessionId);
  }

  /** Write the session to the store, when there is one. */
  persist(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s || !this.store) return;
    this.store.save({
      id: s.id,
      agentId: s.agentId,
      mode: s.mode,
      cwd: s.cwd,
      ...(s.title ? { title: s.title } : {}),
      ...(s.conversationId ? { conversationId: s.conversationId } : {}),
      updatedAt: new Date(s.lastActivity).toISOString(),
      transcript: s.transcript,
    });
  }

  /**
   * Abort any in-flight work for a session and clear the active run.
   */
  cancel(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.abortController?.abort();
    session.abortController = undefined;
    session.activeRunId = undefined;
    session.lastActivity = Date.now();
  }

  /**
   * Close a session: abort any in-flight work and let it go from memory.
   * It stays in the store, so the editor can load it again.
   */
  close(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    session.abortController?.abort();
    this.sessions.delete(sessionId);
    return true;
  }

  /**
   * Close all sessions. Called during shutdown.
   */
  closeAll(): void {
    for (const session of this.sessions.values()) {
      session.abortController?.abort();
    }
    this.sessions.clear();
  }
}
