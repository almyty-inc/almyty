/**
 * Secrets stay on the user's machine.
 *
 * What an editor tool call hands back (a file, a command's output) is
 * posted to almyty, where the run keeps it and the model reads it. A
 * terminal opened by the editor inherits the editor's whole environment,
 * so a model that runs `env` would copy every token in it into the run.
 *
 * Two guards, both here before anything leaves the machine:
 * - `redactSecrets`: secret-looking values in a result are replaced with
 *   `[redacted]` (env lines whose name says TOKEN, KEY, SECRET, PASSWORD,
 *   AUTH, CREDENTIAL, COOKIE or SESSION; bearer tokens; key=value pairs
 *   whose value is data; JWTs; well-known token prefixes; passwords in
 *   URLs). Source code comes through as written: in `password:
 *   String(input.password ?? '')` or `token = process.env.TOKEN` the value
 *   is code (a call, a property access, a template, an identifier) and an
 *   obvious placeholder (`'changeme'`, `'test-password'`) is no secret.
 *   The same rules the backend masks a run's tool events with
 *   (maskSecretText in backend/src/modules/agents/tool-event-details.ts),
 *   plus env lines.
 * - `refusedCommand`: commands whose point is to print the environment or
 *   a secret file (`env`, `printenv`, `set`, `export -p`, `cat .env`,
 *   `cat ~/.ssh/id_rsa`) are not run; the model reads why.
 *
 * Every pattern is linear (no nested or overlapping quantifiers).
 */

export const REDACTED = '[redacted]';

/** An environment variable name that says it holds a secret. */
const SECRET_NAME = /TOKEN|KEY|SECRET|PASSWORD|PASSWD|PASS\b|AUTH|CREDENTIAL|COOKIE|SESSION|PRIVATE/i;

/** One `NAME=value` line (optionally `export NAME=value` or `declare -x NAME="value"`). */
const ENV_LINE = /^([ \t]*(?:export\s+|declare\s+-x\s+)?)([A-Za-z_]\w*)=("[^"\n]*"|'[^'\n]*'|\S*)/gm;

/** `key: value` / `key=value` where the key names a secret; the value is quoted or runs to a delimiter. */
const SECRET_PAIR =
  /\b(token|access_token|refresh_token|api[_-]?key|password|passwd|secret|client_secret|authorization)(["']?)(\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|`[^`\n]*`|[^\s"',;}&]+)/gi;

/** Words that make a literal an obvious placeholder, not a secret. */
const PLACEHOLDER = /^(?:|\*+|x+|\.+|<[^>]*>|\[[^\]]*\]|\{\{[^}]*\}\}|\$\{[^}]*\}|\$\w+|%\w+%)$|test|example|sample|dummy|fake|placeholder|changeme|change[-_ ]me|your[-_ ]|redacted|hidden|secret|password|xxx|\s/i;

/**
 * Whether a key's value is code or a placeholder rather than a secret:
 * a call (`String(x)`), a property access (`input.password`), a template,
 * a keyword, a number, a type or variable name without digits (`string`,
 * `pwd`), a comparison or arrow (`password === x`, `token => ...`), or a
 * quoted literal that is plainly a placeholder.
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
  // `password: pwd`, `token = value`; a compact `password=hunter` is data (a query string, a log line).
  if (/^[A-Za-z_$][A-Za-z_$]*[?!]?$/.test(value) && /\s|:/.test(separator)) return true;
  return PLACEHOLDER.test(value) && !/[0-9]/.test(value);
}

/** A result's text with secret-looking values replaced by `[redacted]`. */
export function redactSecrets(text: string): string {
  if (!text) return text;
  return text
    .replace(ENV_LINE, (line, lead: string, name: string, value: string) =>
      SECRET_NAME.test(name) && value.trim() ? `${lead}${name}=${REDACTED}` : line,
    )
    .replace(/\b(bearer|basic)\s+[\w.~+/=-]+/gi, `$1 ${REDACTED}`)
    .replace(SECRET_PAIR, (pair, key: string, close: string, separator: string, value: string) => {
      if (value === REDACTED || isCodeOrPlaceholder(value, separator)) return pair;
      const quote = /^["'`]/.test(value) ? value[0] : '';
      return `${key}${close}${separator}${quote}${REDACTED}${quote}`;
    })
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, REDACTED)
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|sk-[\w-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|glpat-[\w-]{20,}|almyty_[\w-]{16,})/g,
      REDACTED,
    )
    .replace(/(https?:\/\/)[^\s/:@]+:[^\s/@]+@/gi, `$1${REDACTED}@`);
}

/** Commands that only print the environment, when run bare. */
const PRINTS_ENVIRONMENT = /^(?:env|printenv|set|export|declare\s+-[px]|export\s+-p|typeset\s+-x|compgen\s+-v)$/;
/** Commands that print a file. */
const READERS = new Set(['cat', 'less', 'more', 'head', 'tail', 'bat', 'batcat', 'strings', 'xxd', 'od', 'base64', 'nl', 'tac', 'type', 'grep', 'rg', 'awk', 'sed']);

/** A path to a file that holds secrets: .env files, SSH keys, credential stores. */
export function isSecretPath(path: string): boolean {
  const p = path.replace(/^["']|["']$/g, '');
  const name = p.split('/').pop() ?? p;
  if (/^\.env(?:\.[\w.-]+)?$/.test(name) && !/\.(?:example|sample|template|dist|defaults)$/.test(name)) return true;
  if (/(?:^|\/)\.ssh(?:\/|$)/.test(p)) return !name.endsWith('.pub') && name !== 'known_hosts' && name !== 'config';
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)$/.test(name)) return true;
  if (/(?:^|\/)\.aws\/(?:credentials|config)$/.test(p)) return true;
  if (/(?:^|\/)\.(?:almyty|docker|kube|gnupg|config\/gcloud|config\/gh)\//.test(p)) return true;
  return ['.netrc', '.npmrc', '.pypirc', '.pgpass', '.git-credentials', 'credentials.json', 'credentials', '.htpasswd'].includes(name);
}

/**
 * Why a command is not run, or null when it may be: one that prints the
 * whole environment or a secret file. Each part of a pipeline or command
 * list is looked at on its own.
 */
export function refusedCommand(command: string): string | null {
  const parts = command.split(/\|\|?|&&|;|\n/).map((p) => p.trim()).filter(Boolean);
  for (const part of parts) {
    const words = part.split(/\s+/);
    // `env`, `printenv HOME` and `sudo env` all print; `env FOO=1 npm test` runs npm.
    const bare = words.filter((w) => w !== 'sudo' && w !== 'command' && w !== 'builtin');
    const head = bare[0] ?? '';
    if (PRINTS_ENVIRONMENT.test(bare.join(' ')) || head === 'printenv' || (head === 'env' && bare.slice(1).every((w) => w.startsWith('-')))) {
      return (
        `Refused: \`${part}\` would print the environment, which holds the user's tokens and keys, into the run. ` +
        'Read the one setting you need from the project files instead, or ask the user.'
      );
    }
    if (READERS.has(head) && bare.slice(1).some((w) => !w.startsWith('-') && isSecretPath(w.replace(/^~\//, '/home/')))) {
      return (
        `Refused: \`${part}\` would print a file that holds secrets (.env, SSH keys, credential files) into the run. ` +
        'Ask the user for the one value you need, or read an example file (.env.example) instead.'
      );
    }
  }
  return null;
}
