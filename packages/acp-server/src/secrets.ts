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
 *   AUTH, CREDENTIAL, COOKIE or SESSION; bearer tokens; key=value pairs;
 *   JWTs; well-known token prefixes; passwords in URLs). The same patterns
 *   the backend masks a run's tool events with (maskSecretText in
 *   backend/src/modules/agents/tool-event-details.ts), plus env lines.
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

/** A result's text with secret-looking values replaced by `[redacted]`. */
export function redactSecrets(text: string): string {
  if (!text) return text;
  return text
    .replace(ENV_LINE, (line, lead: string, name: string, value: string) =>
      SECRET_NAME.test(name) && value.trim() ? `${lead}${name}=${REDACTED}` : line,
    )
    .replace(/\b(bearer|basic)\s+[\w.~+/=-]+/gi, `$1 ${REDACTED}`)
    .replace(/\b(token|access_token|refresh_token|api[_-]?key|password|passwd|secret|client_secret|authorization)(["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi, `$1$2${REDACTED}`)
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
