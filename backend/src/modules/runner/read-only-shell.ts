/**
 * The shell an explorer may use: read commands only, checked here before
 * the call is dispatched (ToolExecutorService, `readOnly` calls).
 *
 * An explorer in Explore, extract, patch only looks around
 * (agents/read-only-run.ts). On a coding agent whose only tool is a
 * runner's `shell.exec` that used to leave it with nothing to look with:
 * the runner has no read-only mode and no read-only checkout, so a shell
 * that can `git push` was simply left out. This policy is the guard
 * instead. A command runs only when every part of it is a read command on
 * the list below, with no option on that command that writes or runs
 * something else. Anything this parser cannot see through is refused
 * rather than guessed at:
 *
 *  - no expansion of any kind: `$`, backticks, `$(...)`, `${...}`, `$'...'`,
 *    brace expansion `{a,b}`, process substitution, subshells `( )`;
 *  - no redirection (`>`, `>>`, `<`, `<<`, `&>`, `2>`), no background `&`,
 *    no newline-separated commands, no comments;
 *  - no environment assignments (`FOO=bar ls`) and no `env` parameter on
 *    the call (GIT_PAGER, GIT_EXTERNAL_DIFF and the like run programs);
 *  - a glob may not start a word (or follow a bare dash) unless `--` came
 *    first, so a file named `--pre=sh` cannot turn into an option;
 *  - `|`, `&&`, `||` and `;` may join parts, and every part is checked on
 *    its own: `cat x | tee y` and `ls && rm -rf .` are refused.
 *
 * The command name must be a bare name on the list (no path), so
 * `/bin/rm` or `./script` never matches.
 */

/** The read commands, in the order the refusal names them. */
export const READ_ONLY_COMMANDS = [
  'ls', 'cat', 'head', 'tail', 'wc', 'find', 'grep', 'egrep', 'fgrep', 'rg',
  'git', 'tree', 'file', 'stat', 'sed', 'awk', 'pwd', 'cut', 'du',
] as const;

/** git subcommands that only read. */
export const READ_ONLY_GIT_SUBCOMMANDS = ['log', 'show', 'diff', 'status', 'blame', 'ls-files', 'grep', 'rev-parse', 'ls-tree'] as const;

const COMMANDS: ReadonlySet<string> = new Set(READ_ONLY_COMMANDS);
const GIT_SUBCOMMANDS: ReadonlySet<string> = new Set(READ_ONLY_GIT_SUBCOMMANDS);

const MAX_COMMAND_LENGTH = 4000;

/** What the model reads when a command is refused, before the reason. */
export const READ_ONLY_SHELL_RULE =
  `Explorers can only read: ${READ_ONLY_COMMANDS.join(', ')} ` +
  `(git only ${READ_ONLY_GIT_SUBCOMMANDS.join(', ')}; sed only with -n and a print script; find without -exec or -delete), ` +
  'joined with |, &&, || or ;. No redirection (>, >>, tee), no $ or backtick expansion, no subshells, no environment variables.';

/** A short note for the shell tool's description in a read-only run. */
export const READ_ONLY_SHELL_NOTE = `While exploring this shell only runs read commands. ${READ_ONLY_SHELL_RULE}`;

interface Word {
  value: string;
  /** Where the first unquoted glob character (`*`, `?`, `[`) is in `value`, or -1. */
  globAt: number;
}

type Token = { kind: 'word'; word: Word } | { kind: 'op'; op: '|' | '&&' | '||' | ';' };

class Refused extends Error {}

/**
 * Split a command into words and the operators between them, the way a
 * POSIX shell would, refusing everything that would make the words differ
 * from what the shell runs.
 */
function tokenize(command: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let current: Word | null = null;
  const flush = () => {
    if (current) tokens.push({ kind: 'word', word: current });
    current = null;
  };
  const word = (): Word => (current ??= { value: '', globAt: -1 });

  while (i < command.length) {
    const c = command[i];
    // Control characters (newline, carriage return, NUL, ...) separate or hide commands.
    if (c < ' ' && c !== '\t') throw new Refused('the command must be one line');
    if (c === ' ' || c === '\t') {
      flush();
      i++;
      continue;
    }
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) throw new Refused('an unclosed quote');
      word().value += command.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (c === '"') {
      const w = word();
      i++;
      let closed = false;
      while (i < command.length) {
        const d = command[i];
        if (d === '"') {
          closed = true;
          i++;
          break;
        }
        if (d === '$' || d === '`') throw new Refused('$ and backtick expansion');
        if (d < ' ' && d !== '\t') throw new Refused('the command must be one line');
        if (d === '\\') {
          const n = command[i + 1];
          if (n === '"' || n === '\\') {
            w.value += n;
            i += 2;
            continue;
          }
          if (n === '$' || n === '`') throw new Refused('$ and backtick expansion');
          w.value += d;
          i++;
          continue;
        }
        w.value += d;
        i++;
      }
      if (!closed) throw new Refused('an unclosed quote');
      continue;
    }
    if (c === '\\') {
      const n = command[i + 1];
      if (n === undefined || n < ' ') throw new Refused('a trailing backslash');
      word().value += n;
      i += 2;
      continue;
    }
    if (c === '$' || c === '`') throw new Refused('$ and backtick expansion');
    if (c === '(' || c === ')') throw new Refused('subshells');
    if (c === '{' || c === '}') throw new Refused('brace expansion');
    if (c === '>' || c === '<') throw new Refused('redirection');
    if (c === '#' && !current) throw new Refused('comments');
    if (c === '|' || c === '&' || c === ';') {
      flush();
      const two = command.slice(i, i + 2);
      if (two === '&&' || two === '||') {
        tokens.push({ kind: 'op', op: two });
        i += 2;
      } else if (c === '&') {
        throw new Refused('running in the background');
      } else if (two === '|&' || two === ';;' || two === ';&') {
        throw new Refused(`"${two}"`);
      } else {
        tokens.push({ kind: 'op', op: c as '|' | ';' });
        i++;
      }
      continue;
    }
    if ((c === '*' || c === '?' || c === '[') && word().globAt < 0) {
      word().globAt = word().value.length;
    }
    word().value += c;
    i++;
  }
  flush();
  return tokens;
}

/** The parts of a command between its operators, each a list of words. */
function segments(tokens: Token[]): Word[][] {
  const out: Word[][] = [[]];
  for (const t of tokens) {
    if (t.kind === 'op') out.push([]);
    else out[out.length - 1].push(t.word);
  }
  if (out.some((s) => s.length === 0)) throw new Refused('an empty command between operators');
  return out;
}

/** A long option, as given (`--output=x` -> `--output`). */
function longName(arg: string): string {
  const eq = arg.indexOf('=');
  return eq < 0 ? arg : arg.slice(0, eq);
}

/**
 * Whether `arg` names one of `forbidden` long options, counting the
 * unambiguous abbreviations GNU getopt and git accept (`--outp` for
 * `--output`).
 */
function isLong(arg: string, forbidden: readonly string[]): boolean {
  if (!arg.startsWith('--') || arg === '--') return false;
  const name = longName(arg);
  return forbidden.some((f) => f === name || (name.length > 2 && f.startsWith(name)));
}

/** Whether `arg` is a bundle of short options (`-rn`) holding any of `letters`. */
function hasShort(arg: string, letters: string): boolean {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) return false;
  return [...arg.slice(1)].some((ch) => letters.includes(ch));
}

/** Arguments before `--` (options can only come before it). */
function optionArgs(args: string[]): string[] {
  const end = args.indexOf('--');
  return end < 0 ? args : args.slice(0, end);
}

const SED_SCRIPT = /^(?:(?:\d+|\$)(?:,(?:\d+|\$|\+\d+|~\d+))?|\/[^/\\]*\/(?:,(?:\/[^/\\]*\/|\d+|\$))?)?p$/;

function checkSed(args: string[]): void {
  const scripts: string[] = [];
  const files: string[] = [];
  let quiet = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      files.push(...args.slice(i + 1));
      break;
    }
    if (a === '-n' || a === '--quiet' || a === '--silent') {
      quiet = true;
      continue;
    }
    if (a === '-E' || a === '-r' || a === '--regexp-extended') continue;
    if (a === '-e' || a === '--expression') {
      const s = args[++i];
      if (s === undefined) throw new Refused('sed -e needs a script');
      scripts.push(s);
      continue;
    }
    if (a.startsWith('--expression=')) {
      scripts.push(a.slice('--expression='.length));
      continue;
    }
    if (/^-[nEr]+$/.test(a)) {
      if (a.includes('n')) quiet = true;
      continue;
    }
    if (/^-[nEr]*e$/.test(a)) {
      if (a.includes('n')) quiet = true;
      const s = args[++i];
      if (s === undefined) throw new Refused('sed -e needs a script');
      scripts.push(s);
      continue;
    }
    if (a.startsWith('-')) throw new Refused(`sed ${a} (only -n, -E and -e are allowed; no -i or script files)`);
    files.push(a);
  }
  if (!scripts.length) {
    const first = files.shift();
    if (first === undefined) throw new Refused('sed needs a script');
    scripts.push(first);
  }
  if (!quiet) throw new Refused('sed without -n');
  for (const s of scripts) {
    for (const part of s.split(';')) {
      if (!SED_SCRIPT.test(part.trim())) throw new Refused(`sed script "${s}" (only line or /pattern/ ranges ending in p, like 10,40p)`);
    }
  }
}

function checkAwk(args: string[]): void {
  let program: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (program !== undefined) continue;
    if (a === '-F' || a === '-v') {
      i++;
      continue;
    }
    if (/^-F./.test(a) || /^-v./.test(a)) continue;
    if (a.startsWith('-')) throw new Refused(`awk ${a} (only -F and -v are allowed)`);
    program = a;
  }
  if (program === undefined) throw new Refused('awk needs a program');
  if (/system|getline|close|fflush|[|>@]/.test(program)) {
    throw new Refused('awk programs that run commands, write files or read other input (system, getline, |, >, @)');
  }
}

function checkFind(args: string[]): void {
  const forbidden = ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'];
  const bad = args.find((a) => forbidden.includes(a));
  if (bad) throw new Refused(`find ${bad}`);
}

function checkGit(args: string[]): void {
  let i = 0;
  // Global options before the subcommand.
  while (i < args.length && args[i].startsWith('-')) {
    const a = args[i];
    if (a === '-C') {
      if (args[i + 1] === undefined) throw new Refused('git -C needs a path');
      i += 2;
      continue;
    }
    if (a === '--no-pager' || a === '--bare' || a === '--literal-pathspecs' || a === '--no-optional-locks' || a === '--no-replace-objects') {
      i++;
      continue;
    }
    if (a.startsWith('--git-dir=') || a.startsWith('--work-tree=')) {
      i++;
      continue;
    }
    throw new Refused(`git ${a} (only -C, --no-pager, --git-dir and --work-tree go before the subcommand)`);
  }
  const sub = args[i];
  if (!sub || !GIT_SUBCOMMANDS.has(sub)) throw new Refused(`git ${sub ?? ''}`.trim() + ` (only git ${READ_ONLY_GIT_SUBCOMMANDS.join(', ')})`);
  const rest = optionArgs(args.slice(i + 1));
  for (const a of rest) {
    if (isLong(a, ['--output', '--ext-diff', '--textconv', '--open-files-in-pager', '--paginate', '--exec'])) {
      throw new Refused(`git ${sub} ${a} (writes a file or runs a program)`);
    }
    if (sub === 'grep' && hasShort(a, 'O')) throw new Refused(`git grep ${a} (opens a pager program)`);
  }
}

function checkRg(args: string[]): void {
  for (const a of optionArgs(args)) {
    if (isLong(a, ['--pre', '--pre-glob'])) throw new Refused(`rg ${a} (runs a program on each file)`);
  }
}

function checkTail(args: string[]): void {
  for (const a of optionArgs(args)) {
    if (hasShort(a, 'fF') || isLong(a, ['--follow', '--retry'])) throw new Refused(`tail ${a} (never ends)`);
  }
}

function checkTree(args: string[]): void {
  for (const a of optionArgs(args)) {
    if (hasShort(a, 'oR') || isLong(a, ['--output'])) throw new Refused(`tree ${a} (writes files)`);
  }
}

function checkFile(args: string[]): void {
  for (const a of optionArgs(args)) {
    if (hasShort(a, 'C') || isLong(a, ['--compile'])) throw new Refused(`file ${a} (writes a file)`);
  }
}

/** Why one part of the command is refused, thrown; returns when it only reads. */
function checkSegment(words: Word[]): void {
  const name = words[0].value;
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(name)) throw new Refused('environment variable assignments');
  if (words[0].globAt >= 0 || !COMMANDS.has(name)) throw new Refused(`"${name}" is not a read command`);
  const args = words.slice(1);
  const dashDash = args.findIndex((w) => w.value === '--' && w.globAt < 0);
  args.forEach((w, idx) => {
    if (w.globAt < 0 || (dashDash >= 0 && idx > dashDash)) return;
    // A glob that could expand to an option a file name chooses: one with
    // nothing before it (`*`), or after a bare dash (`-*`, `--pr*`). One
    // after `--include=` or `src/` keeps its option or path.
    const prefix = w.value.slice(0, w.globAt);
    if (prefix === '' || (prefix.startsWith('-') && !prefix.includes('='))) {
      throw new Refused(`a glob that could expand to an option ("${w.value}"); put -- before it`);
    }
  });
  const values = args.map((w) => w.value);
  switch (name) {
    case 'sed':
      return checkSed(values);
    case 'awk':
      return checkAwk(values);
    case 'find':
      return checkFind(values);
    case 'git':
      return checkGit(values);
    case 'rg':
      return checkRg(values);
    case 'tail':
      return checkTail(values);
    case 'tree':
      return checkTree(values);
    case 'file':
      return checkFile(values);
    default:
      return;
  }
}

/**
 * Why a read-only run may not run this `shell.exec` call, in words its
 * model reads, or null when every part of the command only reads.
 */
export function readOnlyShellRefusal(params: { command?: unknown; env?: unknown } | null | undefined): string | null {
  const refuse = (why: string) => `Refused: ${why}. ${READ_ONLY_SHELL_RULE}`;
  const command = params?.command;
  if (typeof command !== 'string' || !command.trim()) return refuse('no command');
  if (command.length > MAX_COMMAND_LENGTH) return refuse('the command is too long');
  const env = params?.env;
  if (env !== undefined && env !== null && (typeof env !== 'object' || Object.keys(env as object).length > 0)) {
    return refuse('environment variables');
  }
  try {
    for (const words of segments(tokenize(command))) checkSegment(words);
    return null;
  } catch (err) {
    if (err instanceof Refused) return refuse(err.message);
    throw err;
  }
}

/** Runner methods that only report on the runner. */
export const READ_ONLY_RUNNER_METHODS: ReadonlySet<string> = new Set(['runner.info', 'agent.list']);

/** Runner methods a read-only run holds behind this policy. */
export const GUARDED_RUNNER_METHODS: ReadonlySet<string> = new Set(['shell.exec']);

/**
 * Why a read-only call may not run this runner method with these
 * parameters, or null when it may: the reporting methods always, a
 * `shell.exec` whose command only reads, nothing else.
 */
export function readOnlyRunnerRefusal(method: string | null | undefined, params: Record<string, unknown> | null | undefined): string | null {
  if (method && READ_ONLY_RUNNER_METHODS.has(method)) return null;
  if (method === 'shell.exec') return readOnlyShellRefusal(params);
  return `${method ?? 'This runner method'} is not available while exploring: this run only reads and reports what it found.`;
}
