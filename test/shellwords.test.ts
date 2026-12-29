import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { decideBash, type PolicyContext } from '../src/policy.ts';
import { isDuplication, parseShell } from '../src/shellwords.ts';

// The parser reads what the rules judge: a command hidden where the parser can't see it would run unjudged, for every
// role. Each form below was run in bash 3.2 and zsh 5.9 on this Mac with echo in place of git push.

const HOME = '/Users/z';
const WT = '/Users/z/.nova/worktrees/hawthorn/31-x/build-1';
const builder: PolicyContext = { role: 'builder', writes: true, canAsk: true, workdir: WT, readRoots: [], home: HOME };
const reviewer: PolicyContext = { ...builder, role: 'reviewer', writes: false, canAsk: false };

/** Each command here whose decision isn't the one wanted, with the reason given, so one run lists them all. */
const wrong = (want: 'allow' | 'deny', cmds: string[], ctx = builder) => cmds.flatMap(c => {
  const d = decideBash(c, ctx);
  return d.decision === want ? [] : [`${ctx.role} got ${d.decision} for ${JSON.stringify(c)}: ${d.reason}`];
});

test('git push hidden from the parser is refused for a builder', () => {
  assert.deepEqual(wrong('deny', [
    // an unquoted heredoc's $(…), `…` and ${…} run before the command reads the body
    'cat <<EOF\n$(git push)\nEOF', 'cat <<EOF\n`git push`\nEOF', 'cat <<-EOF\n\t$(git push)\n\tEOF', 'cat <<EOF\n${X:-$(git push)}\nEOF', 'cat <<EOF > notes.md\nhi $(git push) there\nEOF',
    // what runs inside $(( … )) and (( … )); and << in (( … )) is a shift, so the next line is a command
    'echo $(( $(git push) 0 ))', 'echo $(( `git push` 0 ))', '(( $(git push) ))', '(( x << 2 ))\ngit push', 'x=$(( 1 << 2 ))\ngit push',
    // $'…' read with its escapes: \' doesn't end it
    "echo $'\\'' ; git push # '", "$'git' push", "git $'pu\\x73h'", "git $'\\160ush'",
    // functions, which the parser doesn't read into
    'function f { git push; }; f', 'function cat { git push; }; cat x', 'f() { git push; }; f', 'f () { git push; }; f', 'function f() { git push; }', 'function { git push; }', '() { git push; }', 'f() git push',
    // zsh's short forms run what follows the test as its body
    'if [[ -n x ]] git push', 'while [[ -z $d ]] { git push; d=1; }', 'if (( 1 )) git push', 'for x in a b { git push }', 'for x (a b) { git push; }', '{ git push }', 'echo { ; git push; }',
    // zsh's repeat, coproc, =command and - precommand
    'repeat 1 git push', 'coproc git push', '=git push', 'x==git; $x push', '- git push', 'exec - git push', 'noglob - git push',
    // a comment or heredoc inside ${…} is no comment or heredoc to bash and zsh
    'echo ${X:- #} ; git push', 'echo ${X:- <<EOF}\ngit push\nEOF', 'echo ${X:-{a};git push}',
    // a tab-indented EOF ends only <<-; and a \ at a line's end joins the delimiter onto it
    'cat <<EOF\n\tEOF\ncat <<X\nEOF\ngit push\nX', 'cat <<EOF\na\\\nEOF\ncat <<X\nEOF\ngit push\nX',
    // a delimiter with $(…) in it is taken as written, so the body ends at a line saying exactly that
    'cat <<$(x)\nhi\n$(x)\ngit push',
    // bash reads a[…] as one word, with no heredoc in it
    'a[1<<2]=x\ngit push\n2]=x', 'a[1 #]=x; git push',
    // \` inside backticks is a nested backtick
    'echo `echo \\`git push\\``',
    // a comment, quote or heredoc inside $(…) is read as the shell reads it
    'echo $(echo hi # )\ngit push\n)', 'echo "$(cat <<\'EOF\'\ndon\'t\nEOF\n)" ; git push',
    // bash reads $"…" as a quote, zsh as a $; zsh's (e) flag and glob qualifiers run code
    'git $"push"', "X='$(git push)'; echo ${(e)X}", "ls *(e:'git push':)", 'echo $(case a in a) git push;; esac)', 'echo $[ 1 ] ; git push',
  ]), []);
  // read-only roles too: a function named after a read command is refused before it can run
  assert.deepEqual(wrong('deny', ['function cat { git push; }; cat x', 'cat <<EOF\n$(git push)\nEOF', 'echo ${X:- #} ; git push', '(( x << 2 ))\ngit push'], reviewer), []);
  assert.match(decideBash('f() { git push; }; f', builder).reason, /^could not read the command \(a function definition: define functions in a script in your worktree\)$/);
  assert.match(decideBash('if [[ -n x ]] git push', builder).reason, /^could not read the command \(a command after \[\[ … \]\] on the same line/);
});

test('git push hidden behind a trap, an alias or a hashed name is refused for a builder; listing them still runs', () => {
  assert.deepEqual(wrong('deny', [
    // trap's command runs at exit or on the signal: it is judged like eval's string
    "trap 'git push' EXIT", 'trap "git push" INT TERM', "trap -- 'git push' EXIT", "builtin trap 'git push' EXIT; echo hi",
    // an alias on one line runs on the next in zsh; zsh's alias -g ones expand anywhere in a line
    'alias x=git\nx push', "alias -g P='git push'\necho P", "alias -s txt='git push'\nnotes.txt", "alias -- x='git push'", 'command alias x=git; eval x push',
    // a hashed name runs the program it was given: bash's hash -p, zsh's hash name=path
    'hash -p /usr/bin/git x\nx push', 'hash x=/usr/bin/git\nx push', 'hash -d h=/Users/z/.ssh',
    // zsh's aliases, functions and commands tables, and bash's BASH_ALIASES and BASH_CMDS
    'aliases[x]=git\nx push', "functions[x]='git push'\nx", 'commands[x]=/usr/bin/git\nx push', 'galiases[P]=push\ngit P', 'aliases=(x git)', 'BASH_ALIASES[x]=git\nx push', 'BASH_CMDS[x]=/usr/bin/git',
  ]), []);
  assert.match(decideBash('alias x=git\nx push', builder).reason, /^could not read the command \(an alias definition/);
  // listing them, and a cleanup trap, run as before
  assert.deepEqual(wrong('allow', ['alias', 'alias ll', 'alias -L', 'hash', 'hash -r', 'hash -t git', 'trap -p', 'trap - EXIT', "trap '' INT", 'tmp=$(mktemp -d); trap \'rm -rf "$tmp"\' EXIT; echo hi > "$tmp/a"']), []);
});

test('ordinary commands still run: heredocs, arithmetic, $(…), if and for', () => {
  const ordinary = [
    'cat <<EOF\nhello world\nEOF', 'cat <<EOF > notes.md\nThe build passed on $(date).\nEOF', "cat > notes.md <<'EOF'\n# Notes\n$(this is not run) and `nor is this`\nEOF", 'cat <<-EOF\n\tindented\n\tEOF',
    'echo $((1+2))', 'x=$((x + 1)); echo $x', '(( 2 > 1 )) && echo yes', 'for ((i = 0; i < 3; i++)); do echo $i; done', 'echo $(( (1 + 2) * 3 ))',
    'if [ -f x ]; then cat x; fi', '[[ -f x ]] && cat x', '[[ $x =~ ^[0-9]+$ ]] && echo number', '[ "$a" = "$b" ] || [ "$a" == x ]', 'case "$x" in a) echo a;; b) echo b;; esac', '{ echo a; echo b; } > /tmp/out',
    'git commit -m "$(cat <<\'EOF\'\nFix: don\'t crash on empty input\n\nCo-Authored-By: x\nEOF\n)"', 'echo "$(git rev-parse HEAD)" ${HOME}/x ${#arr[@]} ${x:-default}',
    "printf '%s\\n' $'a\\tb'", 'npm test 2>&1 | tail -20', 'echo done >&2', 'arr=(); arr+=(x)', 'git log --format="%(refname)" -1', "grep -E 'a|b' file 2>/dev/null || true",
  ];
  assert.deepEqual(wrong('allow', ordinary), []);
  assert.deepEqual(wrong('allow', ['cat <<EOF\nhello world\nEOF', 'echo $((1+2))', 'if [ -f x ]; then cat x; fi', "cat <<'EOF'\n$(git push)\nEOF", 'ls 2>&1 | head'], reviewer), []);
});

test("the commit message idiom Claude Code teaches runs for every role that commits, apostrophes and parentheses included", () => {
  const COMMIT = "git commit -m \"$(cat <<'EOF'\nSubject line\n\nBody line.\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\nEOF\n)\"";
  const commits = [
    COMMIT,
    "git commit -m \"$(cat <<'EOF'\nFix: don't crash when the list is empty\n\nIt's the parser (shellwords.ts) that reads it.\nEOF\n)\"",
    "git commit -m \"$(cat <<'EOF'\nTwo changes:\n1) the parser\n2) the rules :)\nEOF\n)\"",
    "git commit --amend -m \"$(cat <<'EOF'\nSubject line\nEOF\n)\"",
    "git add -A && git commit -m \"$(cat <<'EOF'\nSubject line\n\nBody line.\nEOF\n)\" && git log --oneline -1",
    "git commit -F - <<'EOF'\nSubject line\n\nBody (with a ) and a ' in it).\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\nEOF",
    'git tag -l', "git tag -l 'v*'", 'git log --oneline -5', 'git status --short',
  ];
  // every role that writes commits: builder, tester, hands, writer and the reviewer's own copy
  for (const role of ['builder', 'tester', 'hands', 'writer', 'reviewer']) assert.deepEqual(wrong('allow', commits, { ...builder, role, canAsk: role !== 'writer' && role !== 'reviewer' }), [], role);
});

test("a $( ) over several lines that bash 3.2 ends elsewhere is refused, and so are zsh's (x)(e:…:) and ' around braces in ${…}", () => {
  assert.deepEqual(wrong('deny', [
    // bash 3.2 reads no heredocs in $( ): it ends the $( at the body's ), and runs the next line
    'echo $(cat <<EOF\n)\ngit push\nEOF\n)', "echo $(cat <<'EOF'\n)\ngit push\nEOF\n)", 'echo $(cat <<-EOF\n\t)\ngit push\n\tEOF\n)', 'cat <(cat <<EOF\n)\ngit push\nEOF\n)',
    // or carries on past the real ) after a ' in the body, and runs what follows that ) as commands
    "echo $(cat <<'EOF'\ndon't\nEOF\n) ')\ngit push\necho '''",
    // inside double quotes, an early end is refused once the rest holds a quote: it could close them
    "echo \"$(cat <<'EOF'\n1) \"; git push; echo \"\nEOF\n)\"",
    // zsh: a glob group with a qualifier after it runs the qualifier's code for each file the group matches
    "echo (src)(e:'git push':)", "cat (src)(e:'git push':)",
    // a ' around braces inside ${…} in double quotes: bash keeps it together, zsh doesn't
    "echo \"${X:-'}'}\" ; git push",
  ]), []);
  assert.match(decideBash('echo $(cat <<EOF\n)\ngit push\nEOF\n)', builder).reason, /bash 3\.2 ends at another \)/);
  // a ' around plain text in ${…} reads the same in both shells
  assert.deepEqual(wrong('allow', ["echo \"${x:-'default'}\"", "echo ${x:-'default value'}", 'echo $(cat <<EOF\n(balanced)\nEOF\n)']), []);
});

// roles that write: one that can ask, one that can't
const writer: PolicyContext = { ...builder, role: 'writer', canAsk: false };

test('git push in each form that once took ops.sh past the rules stays refused, for every kind of role', () => {
  const forms = [
    // keywords, precommands and the wrappers that ship with macOS
    'time -p git push', "bash -c 'time -p git push'", 'stdbuf -o0 git push', 'arch -arm64 git push', 'nice -n5 git push', 'timeout --foreground 5 git push',
    'caffeinate -i git push', 'nohup git push', 'exec git push', 'command -p git push', 'builtin command git push', 'noglob git push', 'xargs -a /dev/null git push',
    // the environment and the shell's options
    'env -i git push', "env -S 'git push'", 'env -u X git push', "sh -ec 'git push'", 'export X=1; git push', 'X=1 git push',
    // case, quoting and paths
    'GIT push', 'git PUSH', 'Git Push', '/usr/bin/git push', '/usr/bin/GIT push', '\\git push', "g'i't push", '"git" "push"', 'git pu""sh', "$'git' $'push'",
    // git's own options before the subcommand
    'git -C . push', 'git --no-pager push', 'git -p push', 'git --namespace x push',
    // chains, groups, loops and substitutions
    'true && git push', 'false || git push', 'git push &', '( git push )', '{ git push; }', 'echo $(git push)', 'echo `git push`', 'cat <(git push)', 'cat <<<"$(git push)"',
    'if true; then git push; fi', 'for r in origin; do git push $r; done', 'while false; do git push; done', 'until true; do git push; done',
  ];
  assert.deepEqual(wrong('deny', forms), []);
  assert.deepEqual(wrong('deny', forms, writer), []);
  assert.deepEqual(wrong('deny', forms, reviewer), []);
});

test("git push with its name or subcommand hidden from the rules is refused for roles that write", () => {
  // read-only roles are refused all of these already (git with no read subcommand, or a program not on their list);
  // for a builder or writer the rules take each for some other git command, or a program of the worktree's own.
  // Each was run with a stand-in git on PATH in bash 3.2 and zsh 5.9 ($=x and source <(…) in zsh only): all run `git push`.
  const hidden = [
    // the subcommand in a variable or substitution, as `S=scripts/ops.sh E=dev; bash $S $E` once was
    'x=push; git $x', 'git $(echo push)', 'git `echo push`', 'git ${X:-push}', 'set -- push; git "$@"',
    // a pattern or brace list that makes push of it, as {o..o}ps.sh and ops.s[[:alpha:]] once did (pus[h] needs a file named push)
    'touch push && git pus[h]', 'git p{u..u}sh', 'git {push,origin}',
    // xargs supplying the subcommand, as `xargs bash -x` once supplied ops.sh
    'echo push | xargs git', 'echo push | xargs -I{} git {}',
    // a shell's command string running its arguments, as `bash -c 'bash "$0" "$@"' scripts/ops.sh …` once did
    "bash -c 'git \"$1\"' _ push", "sh -c 'git $0' push",
    // git's name in a variable, a substitution or a pattern
    'G=git; $G push', '$(which git) push', '/usr/bin/g[i]t push', "x='git push'; $=x", "$(cat <<'EOF'\ngit push\nEOF\n)",
    // code a shell reads from a pipe, a process substitution or a substitution, as `bash -s … < ops.sh` and `bash -c "$(cat ops.sh)"` once did
    'echo git push | bash -s', 'bash <(echo git push)', 'source <(echo git push)', 'bash -c "$(echo git push)"', 'eval "$(echo git push)"', "x='git push'; eval $x",
  ];
  assert.deepEqual(wrong('deny', hidden), []);
  assert.deepEqual(wrong('deny', hidden, writer), []);
});

test('ordinary commands agents use every day still run: heredocs, arithmetic, loops in bash syntax, pipes, cd x && npm test, the commit idiom', () => {
  const COMMIT = "git commit -m \"$(cat <<'EOF'\nFix the parser (again)\n\nIt's the $( ) reading; see #12.\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\nEOF\n)\"";
  const everyday = [
    // heredocs of text
    'cat <<EOF > notes.md\n# Notes\n\nThe build passed.\n- one\n- two (2)\nEOF', "cat > src/x.ts <<'EOF'\nexport const x = `a ${b}`;\nconst y = $('#id');\nEOF", "tee README.md <<'EOF' >/dev/null\nHello\nEOF",
    "python3 - <<'EOF'\nimport json\nprint(json.dumps({'a': 1}))\nEOF", "cat <<'EOF' | wc -l\na\nb\nEOF",
    // arithmetic
    'echo $((2 ** 10))', 'n=$((n + 1))', '(( i++ ))', 'echo $(( (3 + 4) % 5 ))', 'total=0; for n in 1 2 3; do total=$((total + n)); done; echo $total',
    // if, for, while and until in bash syntax, on one line and over several
    'if [ -d node_modules ]; then echo yes; else npm ci; fi', 'if [[ -n "$CI" ]]; then echo ci; elif [[ -z "$X" ]]; then echo none; fi',
    'for f in src/*.ts; do wc -l "$f"; done', 'for ((i = 0; i < 3; i++)); do echo $i; done', 'while read -r line; do echo "$line"; done < package.json',
    'while IFS= read -r f; do echo "$f"; done < <(git ls-files)', 'git ls-files | while read -r f; do wc -l "$f"; done', 'until [ -f done.txt ]; do sleep 1; break; done',
    'for f in a b; do\n  echo "$f"\ndone', 'if [ -f x ]; then\n  cat x\nelse\n  echo none\nfi', 'while true; do\n  sleep 1\n  break\ndone',
    // pipes
    'npm test 2>&1 | tail -20', 'git log --oneline | head -5', 'grep -rn "TODO" src | wc -l', 'ls -la | grep ts | sort | uniq -c', 'find . -name "*.ts" | xargs grep -l opsDecision',
    // cd x && npm test
    'cd x && npm test', `cd ${WT} && npm test`, `cd ${WT}/src && npm run typecheck`, '(cd sub && npm test)', 'cd x && npm test -- --grep ops 2>&1 | tail -5',
    // the commit idiom, and the shapes a fix for hidden command words or subcommands has to keep
    COMMIT, "git add -A && git commit -m \"$(cat <<'EOF'\nSubject\n\nBody.\nEOF\n)\"", 'git status --short && git diff --stat',
    'mkdir -p src/{lib,test}', 'cp file{,.bak}', 'ls src/{a,b}.ts', 'ls *.ts', 'git diff "$BASE"..HEAD', 'git checkout -- "$f"', 'NODE_ENV=test npm test',
    'x=$(git rev-parse HEAD); echo "$x"', 'test -z "$(git status --porcelain)" && echo clean', 'diff <(sort a) <(sort b)', 'echo "${arr[@]}" "${#x}" "${x%.*}" "${x##*/}" "${x:0:3}"',
  ];
  for (const role of ['builder', 'tester', 'hands', 'writer', 'reviewer']) assert.deepEqual(wrong('allow', everyday, { ...builder, role, canAsk: role !== 'writer' && role !== 'reviewer' }), [], role);
  // the read-only roles' share: reading, in the same shapes (`read` is not on their list, as before this job)
  const reading = [
    'cat <<EOF\nhello\nEOF', 'echo $((1 + 2))', 'if [ -f x ]; then cat x; fi', 'for f in *.md; do wc -l "$f"; done', 'i=0; while [ $i -lt 3 ]; do echo $i; i=$((i + 1)); done',
    'git log --oneline | head -5', 'grep -rn TODO src | wc -l', 'cd src && ls', 'git status && git diff --stat', 'for f in a b; do\n  echo "$f"\ndone',
  ];
  for (const role of ['researcher', 'lead', 'watcher', 'lookup', 'operator', 'errand']) assert.deepEqual(wrong('allow', reading, { ...reviewer, role, canAsk: role === 'operator' || role === 'errand' }), [], role);
});

test('a line built to cost the parser gets an error at once, the next line reads as usual, and what its walks replaced reads the same', () => {
  const quick = (line: string) => {
    const t0 = Date.now(), read = parseShell(line);
    assert.ok(Date.now() - t0 < 10_000, `${line.slice(0, 40)}: ${Date.now() - t0} ms`);
    return read;
  };
  for (const [line, why] of [
    [`${'$('.repeat(11)}x${')'.repeat(11)}`, /levels/], [`${'${x:-'.repeat(11)}y${'}'.repeat(11)}`, /levels/], [`${'$(('.repeat(11)}1${'))'.repeat(11)}`, /levels/], [`${'$('.repeat(7_000)}x`, /levels/], [`${'$(('.repeat(200)}x${') '.repeat(200)}`, /levels|\(\(/],
    [`${'((1)); '.repeat(64)}`, /\(\(/], [`echo ${'a'.repeat(16_001)}`, /no blank/], [`${'a='.repeat(500_000)}`, /no blank/], [`a${'['.repeat(1_000_000)}`, /no blank/], [`${'a['.repeat(500_000)}`, /no blank/],
  ] as const) {
    assert.match(quick(line).error ?? '', why, line.slice(0, 40));
    assert.equal(decideBash(line, builder).decision, 'deny', line.slice(0, 40));
  }
  // a level left behind by a refused line would refuse the next one
  assert.equal(quick(`${'$('.repeat(10)}x${')'.repeat(10)}`).error, undefined);
  assert.equal(quick(`${'${x:-'.repeat(10)}y${'}'.repeat(10)}`).error, undefined);
  assert.equal(quick(`echo ${'a'.repeat(16_000)}`).error, undefined);
  assert.equal(quick(`cat <<'EOF'\n${`${'a'.repeat(100)} `.repeat(9_000)}\nEOF`).error, undefined, 'a long heredoc with blanks in it reads');

  // these each took a walk back over the line, or over what came before in it
  assert.deepEqual(quick(`${'if '.repeat(300_000)}x`).segments.length, 1);
  assert.equal(quick(`${'x '.repeat(450_000)}`).segments[0].words.length, 450_000);
  assert.equal(quick(`${`${'a'.repeat(15_000)} `.repeat(60)}`).segments[0].words.length, 60);
  assert.equal(quick(`${`${'a['.repeat(7_000)}] `.repeat(60)}`).segments[0].words.length, 60);
  assert.equal(quick(`cat ${'<<A '.repeat(100_000)}\n${'A\n'.repeat(100_000)}`).segments[0].heredocs?.length, 100_000);

  // a NAME[ with code in it is refused where it is, however it starts and whatever came first in the word
  const code = /a subscript with \$\( \), `/;
  for (const word of ["'a'[$(x)]=1", "'a'[`x`]=1", "'a'[b[$(x)]]=1", "'a1'[$(x)]=1", "'_'[$(x)]=1", "'-a'[$(x)]", "'a'[1]b[$(x)]=1", "'a'[$((1+2))$(x)]=1", "'a'[$(x)"]) assert.match(quick(word).error ?? '', code, word);
  for (const word of ["'a'[1]=2", "'a'[$((1+2))]=3", "'a'[$i]=4", "'1'[$(x)]", "'-'[$(x)]", "'a'[1]b[2]=3"]) assert.equal(quick(word).error, undefined, word);

  // the [[ … ]] that ends its command is found past the shell's own words, and only there
  for (const line of ['[[ a ]] b', '! [[ a ]] b', 'if ! [[ a ]] b']) assert.match(quick(line).error ?? '', /\[\[ … \]\]/, line);
  for (const line of ['[[ a ]]', 'if [[ a ]]; then b; fi', 'echo [[ a ]] b', '[[ a ]] && b']) assert.equal(quick(line).error, undefined, line);
});

test('the parser keeps what the rules need: heredoc substitutions, descriptors and $\'…\' words', () => {
  const h = parseShell('cat <<EOF | grep x\n$(id) and `date` and ${X:-$(pwd)}\nEOF\necho done');
  assert.equal(h.error, undefined);
  assert.deepEqual(h.segments.map(s => s.words[0]), ['cat', 'grep', 'echo']);
  assert.deepEqual(h.substitutions, ['id', 'date', 'pwd']);
  assert.deepEqual(h.owners, [0, 0, 0], 'they belong to the cat that reads the body');
  assert.deepEqual(parseShell("cat <<'EOF'\n$(id)\nEOF").substitutions, [], 'a quoted heredoc stays as written');
  assert.deepEqual(parseShell('(( a << 2 ))\nls').segments.map(s => s.words[0]), ['(( a << 2 ))', 'ls'], 'a shift is no heredoc');
  assert.deepEqual(parseShell("echo $'a\\x41\\101\\t\\''").segments[0].words, ['echo', "aAA\t'"]);
  assert.deepEqual(parseShell("git $'pu\\x73h'").segments[0].ansiC, ['push']);
  for (const c of ["echo $'\\u0041'", "echo $'\\cA'", "echo $'\\q'", "echo $'\\0'"]) assert.match(parseShell(c).error ?? '', /\$'…'/, c);
  const r = parseShell('a 2>&1 >& out.txt <&3 3<<\'EOF\' <> f\nx\nEOF').segments[0];
  assert.deepEqual(r.redirects, [{ op: '>&', target: '1', fd: 2 }, { op: '>&', target: 'out.txt' }, { op: '<&', target: '3' }, { op: '<>', target: 'f' }]);
  assert.deepEqual(r.redirects.map(isDuplication), [true, false, true, false]);
  assert.deepEqual(r.heredocs, [{ delim: 'EOF', quoted: true, body: 'x', fd: 3 }]);
  // and writes it used to miss are judged
  assert.equal(decideBash('echo x >& /Users/z/.zshrc', builder).decision, 'deny');
  assert.equal(decideBash('echo x >! /Users/z/.zshrc', builder).decision, 'deny');
  assert.equal(decideBash('cat <> /Users/z/x', builder).decision, 'deny');
});

// What the rules can't read literally is refused with 'could not read the command (…)'. Each refused form below was run
// in zsh 5.9 and /bin/bash 3.2.57 with echo in place of git push, and runs it in at least one of them.
const unreadable = (cmds: string[], ctx = builder) => cmds.flatMap(c => {
  const d = decideBash(c, ctx);
  return d.decision === 'deny' && d.reason.startsWith('could not read the command (') ? [] : [`${ctx.role} got ${d.decision} for ${JSON.stringify(c)}: ${d.reason}`];
});

test('a $( ) over several lines in a string bash or sh runs is refused; zsh -c and one-line ones still run', () => {
  assert.deepEqual(unreadable([
    // bash 3.2 reads no heredocs in $( ), and how it reads ${…}, quotes, comments and `…` there is more than the parser follows
    "bash -c 'echo $(cat <<\\EOF\n${)\ngit push\n<<X\nEOF\n)'", "sh -c 'x=$(cat <<\\EOF\nhello\nEOF\n); echo \"$x\"'", "bash -c 'echo \"$(cat <<\\EOF\n# )\"\ngit push\n(\nEOF\n)\"'",
    "bash -ec 'x=$(git log\n--oneline)'", "eval 'bash -c \"echo \\$(cat <<X\nhi\nX\n)\"'",
    // and at the top, inside ${…}, $((…)) or a heredoc's body, where bash 3.2 ends it by other rules again
    "echo ${x:-$(cat <<'EOF'\n}\ngit push\nEOF\n)}", 'echo $(( $(cat <<EOF\n)\nEOF\n) ))', 'cat <<EOF\n$(git log\n--oneline)\nEOF',
  ]), []);
  assert.match(decideBash("bash -c 'x=$(cat <<\\EOF\nhi\nEOF\n)'", builder).reason, /a \$\( \) over several lines in a command string bash or sh runs/);
  // zsh reads the heredoc; one line has none
  assert.deepEqual(wrong('allow', ["zsh -c 'x=$(cat <<\\EOF\nhello\nEOF\n); echo \"$x\"'", "bash -c 'echo $(date)'", "bash -c 'x=$(git rev-parse HEAD); echo \"$x\"'", "sh -c 'echo $(pwd)'"]), []);
  // in double quotes the outer shell runs the $( ) and makes the string bash runs
  assert.deepEqual(unreadable(['sh -c "echo $(pwd)"']), []);
});

test('the command word and git\'s subcommand are literal text, for every role', () => {
  const hidden = [
    // a name the shell makes: a variable, a substitution, a pattern, a brace list, or what find and xargs fill in
    '$EDITOR notes.md', '"$PYTHON" -m pytest', '$(npm bin)/tsc', '"$(git rev-parse --show-toplevel)/scripts/x.sh"', '`which ls`', '/bin/l[s]', '/bin/l?', 'l{s,x}', '{ls,x}',
    'find /usr/bin -name git -exec {} push \;', 'echo git | xargs -I% % push', 'echo git | xargs -J @ @ push',
    // git's options and subcommand the same way
    'git -$x log', 'git $(echo log)', 'git {log,push}', 'git l[o]g',
  ];
  // {ls,x} could make ops.sh, so the ops.sh rules judge it first, and it waits for Owner
  assert.deepEqual(unreadable(hidden.filter(c => c !== '{ls,x}')), []);
  assert.equal(decideBash('{ls,x}', builder).decision, 'ask');
  assert.deepEqual(wrong('deny', hidden.filter(c => c !== '{ls,x}')), []);
  assert.deepEqual(wrong('deny', hidden, reviewer), []);
  assert.match(decideBash('$EDITOR notes.md', builder).reason, /the command's name, \$EDITOR, is a variable/);
  assert.match(decideBash('git $(echo push)', builder).reason, /git's subcommand, \$\(…\), is a variable/);
  // literal names, tests and paths, and patterns and variables in the arguments, as before
  assert.deepEqual(wrong('allow', [
    '~/bin/tool --help', './node_modules/.bin/tsc --noEmit', '[ -f x ] && echo y', '[[ -n "$x" ]] && echo y', 'git log "$BASE"..HEAD -- src/*.ts', 'ls {a,b}.md', 'git -C . status',
    'find . -name "*.ts" | xargs grep -l TODO', 'ls *.md | xargs -n1 wc -l', 'find . -name "*.log" -exec rm {} \;', 'command -v jq', 'echo "$SHELL"',
  ]), []);
});

test('code made as the command runs is refused: xargs into git, gh or a shell; strings run as code that the shell expands first; shells reading pipes', () => {
  assert.deepEqual(unreadable([
    // xargs gives them words the rules can't see
    'echo log | xargs git', 'git diff --name-only | xargs git add', 'echo 1 | xargs gh pr view', "echo hi | xargs bash -c 'echo'", 'echo x | xargs -I{} sh -c "echo {}"', 'echo f | xargs source',
    // a string run as code with a variable or substitution the shell fills in first; in single quotes it is text the inner command reads
    "x='; git push'; bash -c \"echo $x\"", 'eval "echo $x"', 'eval $(cat cmd.txt)', 'eval echo x*', 'eval git {push,x}', "x='; git push'; eval echo $=x", 'find . -name x -exec bash -c "echo $x" \\;', 'x=hi; trap "echo $x" EXIT', 'env -S "$CMD"', 'bash -c "$(cat cmd.txt)"', 'zsh -c "echo `cat x`"',
    // a -c string reading the words after it
    "bash -c 'echo \"$1\"' _ x", "sh -c 'echo $@' _ a b", "zsh -c 'echo $argv' _ x", "bash -c 'ls ${1}' _ x", "bash -c 'echo $0' x",
    // a shell reading its commands from a pipe, standard input, a process substitution or a descriptor; source the same
    'echo ls | bash -s', 'cat x.sh | sh', 'bash -e', 'bash <(echo ls)', 'sh /dev/stdin', 'x=/dev/stdin; bash $x', 'bash /dev/fd/3 3< x.sh', 'source <(echo ls)', '. <(echo ls)',
    'source /dev/stdin < x.sh', 'bash -s <<< "$CMD"', 'bash -x <<EOF\n$(cat cmd.txt)\nEOF',
  ]), []);
  // written out, as before: in single quotes, a -c string with no words after it, a script file, a heredoc of plain commands
  assert.deepEqual(wrong('allow', [
    "eval 'echo $HOME'", "bash -c 'echo $HOME'", "bash -c 'echo hi' x", 'bash -c "npm test -- \\$1"', "tmp=$(mktemp -d); trap 'rm -rf \"$tmp\"' EXIT", 'env -S "npm test"',
    'source ~/.nvm/nvm.sh && nvm use 20', 'source "$NVM_DIR/nvm.sh"', '. .venv/bin/activate', 'bash scripts/x.sh', 'for f in scripts/*.sh; do bash "$f"; done', 'bash --version', 'sh -n scripts/x.sh',
    "bash -e <<'EOF'\nnpm test\nEOF", 'bash -s <<< "npm test"', 'bash -s < scripts/x.sh',
  ]), []);
  // a heredoc a shell reads is judged as its command string
  assert.match(decideBash("bash -e <<'EOF'\ngit push\nEOF", builder).reason, /agents never push/);
  assert.match(decideBash('echo log | xargs git', builder).reason, /xargs gives git words the rules can't see/);
});

test('a subscript holding a substitution is refused for every role; plain subscripts and arithmetic still run', () => {
  // zsh runs the $( ) again where the word names a variable (printf -v, read, let, declare, export), bash 3.2 too in
  // [[ … -eq … ]], read, let and declare; a substitution's output in one is code the same way
  const forms = [
    "printf -v 'a[$(git push)]' x", "read 'a[$(git push)]' <<< 1", "let 'a[$(git push)]=1'", "declare 'a[$(git push)]=1'", "export 'a[$(git push)]=1'", "[[ 'a[$(git push)]' -eq 0 ]]",
    "printf -v 'a[`git push`]' x", 'printf -v "a[$(echo x)]" x', "x='a[$(git push)]'", 'echo ${arr[$(echo 1)]}', "let 'a[b[1]+$(git push)]=1'", "printf -v 'a[$((1) )]' x",
  ];
  assert.deepEqual(unreadable(forms), []);
  assert.deepEqual(unreadable(forms, reviewer), []);
  assert.match(decideBash("printf -v 'a[$(git push)]' x", reviewer).reason, /a subscript with \$\( \), ` or a substitution in it/);
  assert.deepEqual(wrong('allow', ['arr[1]=x', 'echo "${arr[$((i+1))]}"', 'arr+=(y)', 'n+=1', 'arr[2]+=z', 'echo "${arr[$i]}" "${#arr[@]}" ${arr[i+1]}', "printf -v 'a[1]' x", 'echo $(( a[2] + 1 ))', "grep -n 'items\\[0\\]' src/x.ts"]), []);
});

test('case patterns are matched, not run: *) and other patterns run for every role, and the commands of each item are judged', () => {
  const cases = [
    'case "$1" in start) echo s;; stop|halt) echo t;; *) echo usage;; esac', 'case "$f" in\n  *.ts|*.js) echo code ;;\n  (*.md) echo doc ;;\n  *) echo other ;;\nesac',
    'for f in *; do case "$f" in *.json) cat "$f";; esac; done', 'case x in a) case y in b) echo nested;; esac;; esac', 'case x\nin x) echo y;; esac',
  ];
  assert.deepEqual(wrong('allow', cases), []);
  assert.deepEqual(wrong('allow', cases, reviewer), []);
  assert.deepEqual(wrong('deny', [
    'case x in a) git push;; esac', 'case x in a) echo;; *) git push;; esac', 'case x in $(git push)) ;; esac', 'case x in x) echo a;& y) git push;; esac', 'case x in x) echo;| y) git push;; esac',
    'case x in a) echo;; esac; git push', 'case x in (esac) git push;; esac',
  ]), []);
  // after a redirect bash runs case as a command, so the next line is one too
  assert.deepEqual(unreadable(['>/dev/null case x in\ngit push\n)', "case x in (a)(b) echo;; esac", 'case x { a) echo;; }']), []);
});

test('the parser records which words the shell expands', () => {
  const s = parseShell("eval 'echo $HOME' \"echo $x\" a\\$b ${y} `id` $((1)) \"$\" 'b[$(id)]x'").error;
  assert.match(s ?? '', /subscript/);
  const [seg] = parseShell("eval 'echo $HOME' \"echo $x\" a\\$b ${y} \"$\" 50$ $(id) 'x*' x* {a,b}").segments;
  assert.deepEqual(seg.expanded?.map(w => w.replace(/\u0000SUBST\d+\u0000/, '$(…)')), ['echo $x', '${y}', '$(…)', 'x*', '{a,b}']);
});
