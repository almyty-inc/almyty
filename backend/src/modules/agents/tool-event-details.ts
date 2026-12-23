import { redactSecrets as redactSecretFields } from '../credentials/secret-redaction';
import { hidePersonalDataAlways } from './run-log-privacy';

/**
 * What a run's `tool.started` and `tool.result` events say about a call,
 * for the clients that stream a run (ACP, the chat CLI, Try it): the
 * arguments it was made with and a bounded preview of what came back, so a
 * person can see the command and its output while the run works.
 *
 * Both are shown to whoever watches the stream, so both are masked the way
 * a run's log is for a viewer (run-log-privacy.ts): secrets first (fields
 * named like one, bearer tokens, key=value pairs, JWTs and well-known token
 * prefixes), then personal data, under the organization's filter (`hide`)
 * and the built-in detector. A filter that fails hides the value
 * altogether. The run itself keeps the real values.
 */

/** Bytes of a result's text a `tool.result` event carries. */
export const TOOL_RESULT_PREVIEW_BYTES = 4096;
/** Bytes of one argument string a `tool.started` event carries. */
export const TOOL_ARGUMENT_PREVIEW_BYTES = 4096;

/** Hides personal data in each value, in order (ToolExecutorService.hidePersonalData over the run's organization). */
export type HideValues = (values: any[]) => Promise<any[]>;

const HIDDEN = '[hidden]';

/** An environment variable name that says it holds a secret. */
const SECRET_ENV_NAME = /TOKEN|KEY|SECRET|PASSWORD|PASSWD|PASS\b|AUTH|CREDENTIAL|COOKIE|SESSION|PRIVATE/i;
/** One `NAME=value` line (`env`, a .env file, `export NAME=value`). */
const ENV_LINE = /^([ \t]*(?:export\s+|declare\s+-x\s+)?)([A-Za-z_]\w*)=("[^"\n]*"|'[^'\n]*'|\S*)/gm;
/** `key: value` / `key=value` where the key names a secret; the value is quoted or runs to a delimiter. */
const SECRET_PAIR =
  /\b(token|access_token|refresh_token|api[_-]?key|password|passwd|secret|client_secret|authorization)(["']?)(\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|`[^`\n]*`|[^\s"',;}&]+)/gi;
/** Words that make a literal an obvious placeholder, not a secret. */
const PLACEHOLDER =
  /^(?:|\*+|x+|\.+|<[^>]*>|\[[^\]]*\]|\{\{[^}]*\}\}|\$\{[^}]*\}|\$\w+|%\w+%)$|test|example|sample|dummy|fake|placeholder|changeme|change[-_ ]me|your[-_ ]|redacted|hidden|secret|password|xxx|\s/i;

/**
 * Whether a key's value is code or a placeholder rather than a secret: a
 * call (`String(x)`), a property access (`input.password`), a template, a
 * keyword, a type or variable name without digits (`string`, `pwd`) after
 * `: ` or ` = `, a comparison or arrow, or a quoted literal that is plainly
 * a placeholder (`'changeme'`, `'test-password'`). Source code a tool reads
 * comes through as written; a compact `password=hunter` (a query string, a
 * log line) does not.
 */
export function isCodeOrPlaceholder(value: string, separator: string): boolean {
  const quote = value[0];
  if (quote === '"' || quote === "'") return PLACEHOLDER.test(value.slice(1, -1));
  if (quote === '`') return true;
  if (/^[=>]/.test(value)) return true;
  if (/^[A-Za-z_$][\w$]*\s*[(<]/.test(value)) return true;
  if (/^[A-Za-z_$][\w$]*(?:\?\.|\.|\[|!\.)/.test(value)) return true;
  if (/^(?:\$\{|\{\{|\(|\[|\{|new\b|await\b|typeof\b)/.test(value)) return true;
  if (/^(?:true|false|null|undefined|None|nil|this|self)$/.test(value)) return true;
  if (/^[A-Za-z_$][A-Za-z_$]*[?!]?$/.test(value) && /\s|:/.test(separator)) return true;
  return PLACEHOLDER.test(value) && !/[0-9]/.test(value);
}

/**
 * Secrets inside free text: env lines named like a secret (`GITHUB_TOKEN=...`),
 * tokens in headers, key=value pairs whose value is data, JWTs, provider
 * token prefixes, passwords in URLs. Mirrored by
 * packages/acp-server/src/secrets.ts, which redacts editor tool results
 * before they leave the user's machine.
 */
export function maskSecretText(text: string): string {
  return text
    .replace(ENV_LINE, (line, lead: string, name: string, value: string) =>
      SECRET_ENV_NAME.test(name) && value.trim() ? `${lead}${name}=[redacted]` : line,
    )
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(SECRET_PAIR, (pair, key: string, close: string, separator: string, value: string) => {
      if (value === '[redacted]' || isCodeOrPlaceholder(value, separator)) return pair;
      const quote = /^["'`]/.test(value) ? value[0] : '';
      return `${key}${close}${separator}${quote}[redacted]${quote}`;
    })
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|glpat-[A-Za-z0-9_-]{20,})\b/g, '[redacted]')
    .replace(/(https?:\/\/)[^\s/:@]+:[^\s/@]+@/gi, '$1[redacted]@');
}

/** `text` cut to at most `bytes` UTF-8 bytes, never in the middle of a character. */
export function cutToBytes(text: string, bytes: number): { text: string; truncated: boolean; bytes: number } {
  const whole = Buffer.byteLength(text, 'utf8');
  if (whole <= bytes) return { text, truncated: false, bytes: whole };
  let cut = Buffer.from(text, 'utf8').subarray(0, bytes).toString('utf8');
  // A character split at the boundary decodes to U+FFFD: drop it.
  while (cut.endsWith('�')) cut = cut.slice(0, -1);
  return { text: cut, truncated: true, bytes: whole };
}

function maskDeep(value: unknown): unknown {
  if (typeof value === 'string') return maskSecretText(cutToBytes(value, TOOL_ARGUMENT_PREVIEW_BYTES).text);
  if (Array.isArray(value)) return value.map(maskDeep);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = maskDeep(v);
    return out;
  }
  return value;
}

/**
 * A call's arguments with secrets masked: fields named like a secret and
 * every header value (credentials/secret-redaction.ts), and secrets inside
 * any string. Internal fields (`_approvalId`, `_toolCallId`) are dropped.
 */
export function maskArguments(args: unknown): unknown {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return maskDeep(args);
  const own = Object.fromEntries(Object.entries(args as Record<string, unknown>).filter(([k]) => !k.startsWith('_')));
  return maskDeep(redactSecretFields(own));
}

/**
 * The text a result reads as: a command's output (stdout, then stderr, and
 * its exit code), a string as it is, anything else as JSON.
 */
export function resultText(result: unknown): string {
  if (result === undefined || result === null) return '';
  if (typeof result === 'string') return result;
  const data = result as Record<string, any>;
  const shell = data && typeof data === 'object' && (typeof data.stdout === 'string' || typeof data.stderr === 'string') ? data : data?.data;
  if (shell && typeof shell === 'object' && (typeof shell.stdout === 'string' || typeof shell.stderr === 'string')) {
    const parts: string[] = [];
    if (shell.stdout) parts.push(String(shell.stdout));
    if (shell.stderr) parts.push(`[stderr]\n${String(shell.stderr)}`);
    const code = shell.exitCode ?? shell.code;
    if (code !== undefined && code !== null) parts.push(`[exit code ${code}]`);
    return parts.join('\n');
  }
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

async function hidden(values: any[], hide: HideValues): Promise<any[]> {
  try {
    const out = await hidePersonalDataAlways(await hide(values));
    return Array.isArray(out) && out.length === values.length ? out : values.map(() => HIDDEN);
  } catch {
    return values.map(() => HIDDEN);
  }
}

/** What `tool.started` adds: the call's `arguments`, masked. */
export async function startedDetails(args: unknown, hide: HideValues): Promise<{ arguments: unknown }> {
  const [shown] = await hidden([maskArguments(args ?? {})], hide);
  return { arguments: shown };
}

/** What `tool.result` adds about a call's outcome. */
export interface ResultDetails {
  /** ok, or error; `waiting` for a call that has not run yet (a machine starting, an approval). */
  status: 'ok' | 'error' | 'waiting';
  /** The first TOOL_RESULT_PREVIEW_BYTES of the result as text, masked. */
  result?: string;
  /** Whether `result` was cut. */
  truncated?: boolean;
  /** The size of the whole result text, in bytes. */
  resultBytes?: number;
  /** The error, masked. */
  error?: string;
}

/** What `tool.result` adds: status, a bounded masked preview of the result, and the error. */
export async function resultDetails(
  outcome: { result?: unknown; error?: string | null; waiting?: boolean },
  hide: HideValues,
): Promise<ResultDetails> {
  const status: ResultDetails['status'] = outcome.waiting ? 'waiting' : outcome.error ? 'error' : 'ok';
  const text = resultText(outcome.result);
  const preview = text ? cutToBytes(text, TOOL_RESULT_PREVIEW_BYTES) : null;
  const error = outcome.error ? maskSecretText(cutToBytes(String(outcome.error), TOOL_RESULT_PREVIEW_BYTES).text) : undefined;
  const values = [preview ? maskSecretText(preview.text) : undefined, error];
  const [shownResult, shownError] = await hidden(values, hide);
  return {
    status,
    ...(preview ? { result: shownResult, truncated: preview.truncated, resultBytes: preview.bytes } : {}),
    ...(error ? { error: shownError } : {}),
  };
}
