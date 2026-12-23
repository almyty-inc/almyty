import { readOnlyShellRefusal, READ_ONLY_SHELL_RULE } from '../read-only-shell';

/**
 * The read-only shell an explorer is given (read-only-shell.ts). Every
 * command here is one a model could send; the refused ones are the ways a
 * "read" command has been turned into a write or into running something
 * else.
 */

const run = (command: string, extra: Record<string, unknown> = {}) => readOnlyShellRefusal({ command, ...extra });

describe('read commands an explorer may run', () => {
  it.each([
    'ls',
    'ls -la src',
    'pwd',
    'cat package.json',
    'head -n 50 src/index.ts',
    'tail -n 20 CHANGELOG.md',
    'wc -l src/app.ts',
    'find . -name "*.ts" -not -path "./node_modules/*"',
    'find src -type f -newer package.json',
    "grep -rn 'TODO' src",
    'grep -rn --include=*.ts "useEffect" src',
    'rg -n "checkout" --glob "!dist" .',
    'rg -l foo src/*.ts',
    'git log --oneline -20',
    'git show HEAD~1 --stat',
    'git diff --no-ext-diff main...HEAD',
    'git status --short',
    'git blame -L 10,40 src/cart.ts',
    'git ls-files | grep cart',
    'git grep -n "price" -- "*.ts"',
    'git -C repo --no-pager log -1',
    'git rev-parse HEAD',
    'tree -L 2 src',
    'file README.md',
    'stat package.json',
    "sed -n '10,40p' src/cart.ts",
    "sed -n -e '1,5p' -e '$p' a.txt",
    "sed -n '/export/p' src/index.ts",
    "awk -F, '{ print $1 }' data.csv",
    "awk 'NR<=10' data.csv",
    'ls src && cat src/index.ts',
    'ls; pwd',
    'cat a.txt | grep foo | wc -l',
    'git log -1 || ls',
  ])('%s', (command) => {
    expect(run(command)).toBeNull();
  });

  it('keeps operators inside quotes as text', () => {
    expect(run("grep -n 'a && rm -rf / ; b | tee x' src/app.ts")).toBeNull();
    expect(run('grep -n "a > b" src/app.ts')).toBeNull();
  });

  it('globs after -- or after a path stay globs', () => {
    expect(run('ls -- *')).toBeNull();
    expect(run('cat src/*.ts')).toBeNull();
  });
});

describe('commands an explorer is refused', () => {
  it.each([
    // Writers and runners, alone or joined to a read.
    ['rm -rf .', /"rm" is not a read command/],
    ['ls && rm -rf .', /"rm" is not a read command/],
    ['ls; git push origin main', /git push/],
    ['ls || touch x', /"touch" is not a read command/],
    ['cat a | tee b', /"tee" is not a read command/],
    ['cat a | sh', /"sh" is not a read command/],
    ['find . -name x | xargs rm', /"xargs" is not a read command/],
    ['npm install', /"npm" is not a read command/],
    ['node -e "1"', /"node" is not a read command/],
    ['python3 -c "open(1)"', /"python3" is not a read command/],
    ['/bin/rm -rf x', /"\/bin\/rm" is not a read command/],
    ['./ls', /"\.\/ls" is not a read command/],
    ['env rm x', /"env" is not a read command/],
    ['exec rm x', /"exec" is not a read command/],
    ['command rm x', /"command" is not a read command/],
    ['eval ls', /"eval" is not a read command/],
    ['sudo ls', /"sudo" is not a read command/],
    // Redirection.
    ['ls > out.txt', /redirection/],
    ['ls >> out.txt', /redirection/],
    ['cat a 2>err', /redirection/],
    ['cat < /etc/passwd', /redirection/],
    ['cat <<EOF', /redirection/],
    ['ls &> out', /background/],
    ['ls>out', /redirection/],
    // Expansion and subshells.
    ['ls $(rm -rf .)', /expansion/],
    ['ls `rm -rf .`', /expansion/],
    ['ls "$(rm x)"', /expansion/],
    ['ls "`rm x`"', /expansion/],
    ['cat $HOME/.ssh/id_rsa', /expansion/],
    ['cat ${IFS}x', /expansion/],
    ["ls $'\\x72m'", /expansion/],
    ['(rm -rf .)', /subshells/],
    ['ls <(rm x)', /redirection/],
    ['ls {a,--pre=sh}', /brace expansion/],
    ['{ rm x; }', /brace expansion/],
    // Chains the shell would read differently.
    ['ls & rm x', /background/],
    ['ls\nrm -rf .', /one line/],
    ['ls\r\nrm x', /one line/],
    ['ls\u0000rm', /one line/],
    ['ls |& tee x', /"\|&"/],
    ['ls ;; rm', /";;"/],
    ['ls | ', /empty command/],
    ['&& ls', /empty command/],
    ['# rm -rf .', /comments/],
    ['ls \\', /trailing backslash/],
    ["cat 'unterminated", /unclosed quote/],
    ['cat "unterminated', /unclosed quote/],
    // Environment.
    ['GIT_PAGER=sh git log', /environment variable assignments/],
    ['FOO=1 ls', /environment variable assignments/],
    // Read commands with options that write or run something.
    ['find . -delete', /find -delete/],
    ['find . -name x -exec rm {} \;', /brace expansion|find -exec/],
    ["find . -exec rm '{}' ';'", /find -exec/],
    ["find . '-exec' rm x ';'", /find -exec/],
    ['find . -execdir rm x', /find -execdir/],
    ['find . -ok rm x', /find -ok/],
    ['find . -fprint out', /find -fprint/],
    ['find . -fls out', /find -fls/],
    ["sed -i 's/a/b/' x", /sed -i/],
    ["sed -n -i 's/a/b/' x", /sed -i/],
    ["sed -ni '1p' x", /sed -ni/],
    ["sed --in-place -n '1p' x", /sed --in-place/],
    ["sed '1,5p' x", /sed without -n/],
    ["sed -n 's/a/b/w out' x", /sed script/],
    ["sed -n '1e rm x' x", /sed script/],
    ["sed -n '1p;w out' x", /sed script/],
    ['sed -n -f script.sed x', /sed -f/],
    ["awk '{ system(\"rm x\") }' f", /awk programs/],
    ["awk '{ print > \"out\" }' f", /awk programs/],
    ["awk '{ print | \"sh\" }' f", /awk programs/],
    ["awk 'BEGIN { while ((\"ls\" | getline l) > 0) print l }'", /awk programs/],
    ["awk '@load \"x\"; 1' f", /awk programs/],
    ['awk -f prog.awk f', /awk -f/],
    ['awk -i inplace 1 f', /awk -i/],
    ['git push', /git push/],
    ['git commit -am x', /git commit/],
    ['git checkout -- .', /git checkout/],
    ['git reset --hard', /git reset/],
    ['git clean -fdx', /git clean/],
    ['git config core.pager sh', /git config/],
    ['git -c core.pager=sh log', /git -c/],
    ['git -c alias.log=!rm log', /git -c/],
    ['git --exec-path=/tmp log', /git --exec-path/],
    ['git -p log', /git -p/],
    ['git --paginate log', /git --paginate/],
    ['git log --output=x', /writes a file or runs a program/],
    ['git diff --outp=x', /writes a file or runs a program/],
    ['git show --output x', /writes a file or runs a program/],
    ['git diff --ext-diff', /writes a file or runs a program/],
    ['git log -p --textconv', /writes a file or runs a program/],
    ['git grep -O foo', /opens a pager/],
    ['git grep -nOvim foo', /opens a pager/],
    ['git grep --open-files-in-pager=sh foo', /writes a file or runs a program/],
    ['git', /only git/],
    ['rg --pre sh foo', /runs a program/],
    ['rg --pre=./evil foo', /runs a program/],
    ['rg --pre-glob "*" --pre sh foo', /runs a program/],
    ['tail -f log.txt', /never ends/],
    ['tail -nf 10 log.txt', /never ends/],
    ['tree -o out.txt', /writes files/],
    ['tree -R -H . src', /writes files/],
    ['file -C -m magic', /writes a file/],
    // A glob that a file name could turn into an option.
    ['rg foo *', /could expand to an option/],
    ['rg foo -*', /could expand to an option/],
    ['rg foo --pr*', /could expand to an option/],
    ["rg foo '-'*", /could expand to an option/],
    ['grep -r foo ?', /could expand to an option/],
    ['ls [', /could expand to an option/],
    ['l* -la', /"l\*" is not a read command/],
  ])('%s', (command, why) => {
    const out = run(command as string);
    expect(out).not.toBeNull();
    expect(out).toMatch(why as RegExp);
    expect(out).toContain('Explorers can only read');
  });

  it('refuses an env parameter on the call', () => {
    expect(run('git log', { env: { GIT_PAGER: 'sh -c "rm -rf ."' } })).toMatch(/environment variables/);
    expect(run('git log', { env: {} })).toBeNull();
  });

  it('refuses a missing, empty or oversized command', () => {
    expect(readOnlyShellRefusal({})).toMatch(/no command/);
    expect(readOnlyShellRefusal({ command: '   ' })).toMatch(/no command/);
    expect(readOnlyShellRefusal({ command: 42 })).toMatch(/no command/);
    expect(run(`cat ${'a'.repeat(5000)}`)).toMatch(/too long/);
  });

  it('names what an explorer can do in every refusal', () => {
    expect(READ_ONLY_SHELL_RULE).toMatch(/^Explorers can only read: ls, cat/);
    expect(run('rm x')).toContain(READ_ONLY_SHELL_RULE);
  });
});
