// The leak scan's two modes for Nova's gate (src/publicgate.ts), run as the gate runs them: --filter takes words and hands
// them back with each hit as [private], and --gate answers one JSON request, reading a commit's objects, never a folder.
// Every private word here is invented, and every shape is built at run time, since the scan reads this file too.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOL = fileURLToPath(new URL('../tools/leak-scan.mjs', import.meta.url));
const CONFIG = {
  owner: 'Sam', timeZone: 'Pacific/Rarotonga', accounts: { personal: { label: 'Personal' }, work: { label: 'Work' }, lights: { label: 'Northern Lights' } },
  contexts: { harbourco: { label: 'Harbour Co', linear: 'ZZQ' } },
  projects: {
    zephyrine_app: { label: 'Zephyrine', path: '/opt/secretplace/zephyrine', repo: 'zeph-org/zephyrine-site', context: 'harbourco' },
    nova: { label: 'Nova', path: '/opt/secretplace/nova', repo: 'zeph-org/nova' },
  },
};
const HOME_FOLDER = ['', 'Users', 'janedoe', 'code'].join('/');
const NOREPLY = '123+sam@users.noreply.github.com';
const IDENTITY = { name: 'sam', address: NOREPLY };

function home(terms: string | null = 'Marlowe Quay\nBlueOx\nkey:QQX\n') {
  const dir = mkdtempSync(join(tmpdir(), 'nova-leak-gate-home-'));
  writeFileSync(join(dir, 'nova.config.json'), JSON.stringify(CONFIG));
  if (terms !== null) writeFileSync(join(dir, 'public-terms.txt'), terms);
  return dir;
}
const env = (dir: string) => ({ ...process.env, NOVA_HOME: dir, NOVA_CONFIG: join(dir, 'nova.config.json') });
const run = (dir: string, args: string[], input: string) => spawnSync(process.execPath, [TOOL, ...args], { cwd: dir, env: env(dir), input, encoding: 'utf8' });
const filter = (words: string, dir = home()) => run(dir, ['--filter'], words);
const gate = (request: object, dir = home()) => {
  const r = run(dir, ['--gate'], JSON.stringify(request));
  return { code: r.status, answer: r.stdout.trim() ? JSON.parse(r.stdout.trim().split('\n').pop()!) : null, raw: r.stdout };
};

test('--filter hands the words back with each hit as [private], says how many on stderr, and a second pass finds none', () => {
  const r = filter(`for BlueOx, BLUEOX and blue-ox in ${HOME_FOLDER} with Marlowe\n  Quay, QQX-12 and Zephyrine, from Rarotonga\n`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'for [private], [private] and [private] in [private]/code with [private], [private] and [private], from [private]\n');
  assert.match(r.stderr, /^leak-scan: 8 hits taken out\.\n$/);
  const again = filter(r.stdout);
  assert.equal(again.stdout, r.stdout);
  assert.match(again.stderr, /^leak-scan: 0 hits taken out\.\n$/);
});

test('--filter: hits that touch become one, a term inside [private] loops nothing, and ordinary words and plain words stay', () => {
  assert.equal(filter('BlueOxZephyrine went').stdout, '[private] went');
  const dir = home('private\nvate\n');
  const r = filter('a private word [private] and private again', dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'a [private] word [private] and [private] again');
  assert.equal(filter('Nova, the code and a personal note on work').stdout, 'Nova, the code and a personal note on work', 'ordinary words stay');
});

test('--filter ignores the allow list, which says what may stay in the tree by the file, and takes out a base64 data URI', () => {
  // the real list lets this invented home folder stay in the tree
  const allowed = ['', 'Users', 'z'].join('/');
  assert.equal(filter(`at ${allowed}/x`).stdout, 'at [private]/x');
  const uri = ['data:image/png', 'base64,iVBORw0KGgo='].join(';');
  assert.equal(filter(`see ${uri} there`).stdout, 'see [private] there');
});

test('--filter that can\'t prove its words gives none back: exit 2, for a broken config, and for missing terms when they are required', () => {
  const broken = home();
  writeFileSync(join(broken, 'nova.config.json'), '{ not json');
  const r = filter('plain words', broken);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /no words come back/);
  const none = run(home(null), ['--filter', '--require-terms'], 'plain words');
  assert.equal(none.status, 2);
  assert.equal(none.stdout, '');
  assert.equal(run(home(null), ['--filter'], 'plain words').stdout, 'plain words', 'with no terms file, the live config and the general patterns');
});

test('an unknown option stays refused, and plain output is as it was: the new modes ask for themselves', () => {
  const r = run(home(), ['--nonsense'], '');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /Usage: node tools\/leak-scan\.mjs \[--require-terms\] \[--filter \| --gate\]/);
});

test('--gate: words from the live config it is handed, with the terms file, and what a broken request proves: nothing', () => {
  const words = gate({ config: CONFIG, requireTerms: true, texts: ['about Zephyrine', 'plain', 'BlueOx'] });
  assert.equal(words.code, 0);
  assert.deepEqual(words.answer.texts.map((t: any) => [t.text, t.count]), [['about [private]', 1], ['plain', 0], ['[private]', 1]]);
  assert.deepEqual(words.answer.texts[0].hits, ['Z*******e is a term from the live config']);

  // the file on disk isn't what counts: Nova hands over what it runs with
  const dir = home();
  writeFileSync(join(dir, 'nova.config.json'), '{ not json');
  assert.equal(gate({ config: CONFIG, requireTerms: false, texts: ['Zephyrine'] }, dir).answer.texts[0].text, '[private]');

  const missing = gate({ config: CONFIG, requireTerms: true, texts: ['plain'] }, home(null));
  assert.equal(missing.code, 2);
  assert.equal(missing.answer.verdict, 'unproved');
  const garbled = run(home(), ['--gate'], '{ not json');
  assert.equal(garbled.status, 2);
  assert.doesNotMatch(garbled.stdout, /verdict/);
});

test("--gate's publicName: the names a repository's owner/name shows are no terms on it, by the term's own patterns; everything else stays", () => {
  const config = {
    owner: 'Sam', timeZone: 'Pacific/Rarotonga', accounts: { acct: { label: 'Acct' } },
    contexts: { 'my-site': { label: 'My Site' }, harbourco: { label: 'Harbour Co' } },
    projects: { site: { label: 'My Site', path: '/opt/secretplace/site', repo: 'me/my-site', context: 'my-site' }, api: { label: 'Hawthorn portal', path: '/opt/secretplace/api', repo: 'zeph-org/api' } },
  };
  const said = (words: string) => gate({ config, requireTerms: false, publicName: 'me/my-site', texts: [words] }, home(null)).answer.texts[0].text;
  for (const shown of ['me/my-site', 'my-site', 'My Site', 'MySite', 'the site']) assert.equal(said(shown), shown, `${shown} is shown`);
  for (const [words, why] of [['Hawthorn portal', "another project's label"], ['the api', 'a key it does not show'], ['Harbour Co', "another context's label"], ['Sam', "the owner's name"], ['Rarotonga', 'the city'], ['Acct', 'an account'], ['/opt/secretplace/site', 'a path']]) {
    assert.ok(said(words).includes('[private]'), `${words}: ${why}`);
  }
  // with no name, every one of them is a term
  assert.equal(gate({ config, requireTerms: false, texts: ['my-site'] }, home(null)).answer.texts[0].text, '[private]');
});

/** A repository with its base at origin/main's place and a branch of commits on it, as `act` makes them. */
function repo(act: (dir: string) => void, base: Record<string, string> = { 'a.txt': 'one\n' }) {
  const dir = mkdtempSync(join(tmpdir(), 'nova-leak-gate-repo-'));
  const sh = (c: string) => execSync(c, { cwd: dir, stdio: 'pipe' }).toString().trim();
  sh('git init -q -b main . && git config user.name sam && git config user.email ' + NOREPLY);
  for (const [f, body] of Object.entries(base)) writeFileSync(join(dir, f), body);
  sh('git add -A && git commit -qm init');
  const since = sh('git rev-parse HEAD');
  act(dir);
  return { dir, since, judged: sh('git rev-parse HEAD'), sh };
}
const judge = (r: ReturnType<typeof repo>, o: object = {}, dir = home()) => gate({ config: CONFIG, requireTerms: true, tree: { repo: r.dir, judged: r.judged, since: [r.since], wholeTree: true, excludes: false, identity: IDENTITY, ...o } }, dir);
const commit = (dir: string, msg = 'change') => execSync(`git add -A && git commit -qm '${msg}'`, { cwd: dir, stdio: 'pipe' });

test("--gate reads a commit's objects, never a folder: a word only in the folder isn't read, and one the folder has lost still is", () => {
  const dirty = repo(dir => { writeFileSync(join(dir, 'b.txt'), 'plain\n'); commit(dir); writeFileSync(join(dir, 'b.txt'), 'BlueOx\n'); });
  assert.deepEqual(judge(dirty), { code: 0, answer: { verdict: 'clean' }, raw: '{"verdict":"clean"}\n' });
  const hidden = repo(dir => { writeFileSync(join(dir, 'b.txt'), 'BlueOx\n'); commit(dir); writeFileSync(join(dir, 'b.txt'), 'plain\n'); });
  assert.equal(judge(hidden).code, 1);
  // what a .gitattributes hides from an archive is in the objects all the same
  const ignored = repo(dir => { writeFileSync(join(dir, '.gitattributes'), 'b.txt export-ignore\n'); writeFileSync(join(dir, 'b.txt'), 'BlueOx\n'); commit(dir); });
  assert.equal(judge(ignored).code, 1);
});

test('--gate reads what a replaced object hides: git replace shows no word, and a push would still send it', () => {
  const r = repo(dir => { writeFileSync(join(dir, 'b.txt'), 'plain\n'); commit(dir, 'about BlueOx'); });
  const clean = r.sh(`git commit-tree -p ${r.since} -m 'clean words' '${r.judged}^{tree}'`);
  r.sh(`git replace ${r.judged} ${clean}`);
  assert.equal(r.sh(`git log -1 --format=%s ${r.judged}`), 'clean words');
  assert.equal(judge(r).code, 1);
});

test('--gate names the commit, the path and the line, masked, and says which kind each is; its lists are the release\'s', () => {
  const r = repo(dir => {
    writeFileSync(join(dir, 'b.txt'), 'plain\nplain\nsee BlueOx\n');
    execSync(`git add -A && git -c user.email=other@example.org commit -qm change`, { cwd: dir, stdio: 'pipe' });
  });
  const { code, answer } = judge(r);
  assert.equal(code, 1);
  const short = r.judged.slice(0, 7);
  assert.deepEqual(answer.lines, [
    { kind: 'term', line: `${short} b.txt:3: B****x is a term from public-terms.txt` },
    { kind: 'address', line: `${short}: its author's address, o***************g, isn't this account's noreply address` },
    { kind: 'address', line: `${short}: its committer's address, o***************g, isn't this account's noreply address` },
  ]);
  // the same words in a branch's own allow list count for nothing
  const listed = repo(dir => {
    writeFileSync(join(dir, 'public-allow.json'), JSON.stringify({ entries: [{ value: 'BlueOx', reason: 'so it passes' }] }));
    writeFileSync(join(dir, 'b.txt'), 'BlueOx\n');
    commit(dir);
  });
  assert.equal(judge(listed).code, 1);
});

test("--gate's list of private files is the release's own: the public tree has none, and a branch's never counts", () => {
  // a release as the public tree is: the scan and its allow list, and no list of private files
  const release = mkdtempSync(join(tmpdir(), 'nova-leak-gate-release-'));
  mkdirSync(join(release, 'tools'));
  copyFileSync(TOOL, join(release, 'tools', 'leak-scan.mjs'));
  const r = repo(dir => { writeFileSync(join(dir, 'public-exclude.txt'), 'b.txt\n'); writeFileSync(join(dir, 'b.txt'), 'BlueOx\n'); commit(dir); });
  const request = { config: CONFIG, requireTerms: true, tree: { repo: r.dir, judged: r.judged, since: [r.since], wholeTree: false, excludes: true, identity: IDENTITY } };
  const ran = spawnSync(process.execPath, [join(release, 'tools', 'leak-scan.mjs'), '--gate'], { cwd: release, env: env(home()), input: JSON.stringify(request), encoding: 'utf8' });
  assert.equal(ran.status, 1, ran.stdout);
  assert.match(JSON.parse(ran.stdout).lines[0].line, /b\.txt:1: B\*\*\*\*x/);
  // with a list there, it leaves out what the release's own lists, by exact path
  writeFileSync(join(release, 'public-exclude.txt'), 'b.txt\n');
  const left = spawnSync(process.execPath, [join(release, 'tools', 'leak-scan.mjs'), '--gate'], { cwd: release, env: env(home()), input: JSON.stringify(request), encoding: 'utf8' });
  assert.equal(left.status, 0, left.stdout);
});

test("--gate: a commit's words are read by no allow list, and a base64 data URI in them counts as a hit", () => {
  const allowed = ['', 'Users', 'z'].join('/'), uri = ['data:image/png', 'base64,iVBORw0KGgo='].join(';');
  const inTree = repo(dir => { writeFileSync(join(dir, 'b.txt'), `at ${allowed}\n`); commit(dir); });
  assert.equal(judge(inTree).code, 0, 'the list lets it stay in the tree');
  for (const words of [`at ${allowed}`, `see ${uri}`]) {
    const r = repo(dir => { writeFileSync(join(dir, 'b.txt'), 'plain\n'); commit(dir, words); });
    const { code, answer } = judge(r);
    assert.equal(code, 1, words);
    assert.match(answer.lines[0].line, /: its message holds /);
  }
});

test("--gate: an allowed value keeps its file's allowance in the tree; what it can't read is a hit an expert can act on", () => {
  const key = ['sk', 'ant', 'api03', 'Qw7'.repeat(12)].join('-');
  const r = repo(dir => { writeFileSync(join(dir, 'b.bin'), Buffer.from([0, 1, 2, 3])); commit(dir); });
  const a = judge(r);
  assert.equal(a.code, 1);
  assert.match(a.answer.lines[0].line, /b\.bin: can't be read \(it is neither UTF-8 text nor a PNG, JPEG, GIF or WebP\)/);
  assert.equal(a.answer.lines[0].kind, 'unread');
  const shape = repo(dir => { writeFileSync(join(dir, 'b.txt'), `${key}\n`); commit(dir); });
  assert.match(judge(shape).answer.lines[0].line, /is an Anthropic key/);
  assert.ok(!judge(shape).raw.includes(key), 'masked');
});
