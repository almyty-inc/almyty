import { compatClientOf } from './compat-conversation.helper';

/**
 * Where a run came from, for the run page's "Started from" line.
 *
 * Most surfaces stamp `metadata.source` themselves (`openai_compat`,
 * `anthropic_messages`, `mcp`, a channel's adapter, the scheduler). A
 * client of the unified agent endpoint (`/:org/:agent/...`) or of
 * POST /agents/:id/runs can say which client it is with this header (the
 * chat CLI: `chat_cli`, the ACP server: `acp`); only the values below are
 * taken, so the run page never shows a label a caller made up.
 */
export const RUN_SOURCE_HEADER = 'x-almyty-source';

/** Sources a client may claim with RUN_SOURCE_HEADER. */
export const CLIENT_RUN_SOURCES = ['chat_cli', 'acp'] as const;

/** The source a request claims, when it is one a client may claim. */
export function claimedRunSource(headers: Record<string, unknown> | undefined): string | null {
  const raw = headers?.[RUN_SOURCE_HEADER];
  const value = (Array.isArray(raw) ? raw[0] : raw);
  if (typeof value !== 'string') return null;
  const wanted = value.trim().toLowerCase();
  return (CLIENT_RUN_SOURCES as readonly string[]).includes(wanted) ? wanted : null;
}

/**
 * The run metadata a unified-endpoint request starts with: its source (the
 * claimed one, else `fallback`) and its client, from the User-Agent.
 */
export function requestRunMetadata(
  headers: Record<string, unknown> | undefined,
  fallback: string,
): { source: string; client?: { name: string; userAgent: string } } {
  const client = compatClientOf(headers?.['user-agent']);
  return { source: claimedRunSource(headers) ?? fallback, ...(client ? { client } : {}) };
}

/**
 * ACP clients by the name they give in `clientInfo`, as the run page names
 * them: "Started from: VS Code (ACP)". A client not listed is shown by the
 * name it gave.
 */
const EDITOR_CLIENTS: Array<[RegExp, string]> = [
  [/vscode|acp-client/i, 'VS Code'],
  [/^zed/i, 'Zed'],
  [/jetbrains|intellij|pycharm|webstorm|goland|rider/i, 'JetBrains'],
  [/neovim|nvim|codecompanion|avante/i, 'Neovim'],
  [/emacs/i, 'Emacs'],
  [/obsidian/i, 'Obsidian'],
];

/** The editor an ACP run was started from (the `client` the ACP server sends: its `clientInfo`), or null. */
export function editorClientOf(raw: unknown): { name: string; id: string; version?: string } | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
  const id = str(r.name, 80);
  if (!id) return null;
  const known = EDITOR_CLIENTS.find(([pattern]) => pattern.test(id));
  const version = str(r.version, 40);
  return { name: known ? known[1] : str(r.title, 40) ?? id.slice(0, 40), id, ...(version ? { version } : {}) };
}

/**
 * What a run started on POST /agents/:id/runs records about where it came
 * from: the source a client may claim (RUN_SOURCE_HEADER), and for an ACP
 * run the editor it was started from. Empty when it claims none.
 */
export function startRunMetadata(headers: Record<string, unknown> | undefined, body: { client?: unknown } | undefined): Record<string, any> {
  const source = claimedRunSource(headers);
  if (!source) return {};
  const client = source === 'acp' ? editorClientOf(body?.client) : null;
  return { source, ...(client ? { client } : {}) };
}
