import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { EnvError, envFiles, readEnv, writeEnv } from '../src/envfiles.ts';

// a project as the panel finds it, with the places a .env must never come from
const base = mkdtempSync(join(tmpdir(), 'nova-env-test-'));
const root = join(base, 'project'), outside = join(base, 'outside');
const put = (rel: string, text: string, at = root) => { mkdirSync(join(at, rel, '..'), { recursive: true }); writeFileSync(join(at, rel), text); };

// Nova's own sandboxes (an agent's shell, and the one verify runs checks in) refuse every .env read, even a stat, so the
// tests that need .env files on disk run only where one written here can be read back
const envReadable = (() => {
  const probe = join(base, '.env');
  try {
    writeFileSync(probe, 'PROBE=1\n');
    lstatSync(probe);
    readFileSync(probe);
  } catch (e) {
    if (!['EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
    // an agent's shell refuses deleting it as well, and then the folder stays with this one line in it
    try { unlinkSync(probe); } catch { /* refused too, or never written */ }
    try { rmdirSync(base); } catch { /* it still holds the probe */ }
    return false;
  }
  unlinkSync(probe);
  return true;
})();
const needsEnv = { skip: !envReadable && "reading .env files is refused here (Nova's sandboxes refuse them)" };

if (envReadable) {
  put('.env', '# local\nDATABASE_URL=postgres://u:p@localhost/db\n');
  put('.env.example', 'DATABASE_URL=\n');
  put('apps/api/.env', 'STRIPE_KEY=sk_test_1\n');
  put('apps/api/.env.demo', 'DEMO=1\n');
  put('a/b/c/.env', 'DEEP=4\n');
  put('a/b/c/d/.env', 'TOO_DEEP=5\n');
  put('node_modules/pkg/.env', 'THEIRS=1\n');
  put('.claude/worktrees/x/.env.example', 'WORKTREE=1\n');
  put('README.md', 'not an env file');
  put('.env', 'SECRET=outside\n', outside);
  symlinkSync(join(outside, '.env'), join(root, '.env.link'));
  symlinkSync(outside, join(root, 'linked'));
}
const code = (status: number) => (e: unknown) => e instanceof EnvError && e.status === status;

test("a project's .env files: its own folder first, a few levels down, never someone else's code or a symlink", needsEnv, () => {
  assert.deepEqual(envFiles(root).map(f => f.path), ['.env', '.env.example', 'apps/api/.env', 'apps/api/.env.demo', 'a/b/c/.env']);
  assert.equal(envFiles(join(base, 'missing')).length, 0);
});

test('only a .env file inside the project opens: no "..", no absolute path, no symlink, nothing too big', needsEnv, () => {
  const f = readEnv(root, 'apps/api/.env');
  assert.deepEqual([f.path, f.content], ['apps/api/.env', 'STRIPE_KEY=sk_test_1\n']);
  assert.match(f.version, /^[0-9a-f]{16}$/);
  for (const bad of ['../outside/.env', 'apps/../.env', '/etc/.env', 'README.md', '', './.env', 'apps//.env', 'node_modules/pkg/.env', '.claude/worktrees/x/.env.example', 'a/b/c/d/.env']) assert.throws(() => readEnv(root, bad), code(400), bad);
  assert.equal(readEnv(root, 'a/b/c/.env').content, 'DEEP=4\n', 'as deep as the list goes');
  assert.throws(() => readEnv(root, 'missing/.env'), code(404));
  assert.throws(() => readEnv(root, '.env.link'), code(400), 'a symlinked file');
  assert.throws(() => readEnv(root, 'linked/.env'), code(400), 'a file behind a symlinked folder');
  put('big/.env', 'X='.padEnd(300 * 1024, 'x'));
  assert.throws(() => readEnv(root, 'big/.env'), code(413));
});

test('a save writes the version Owner opened, keeps the permissions, and refuses when the file changed meanwhile', needsEnv, () => {
  put('apps/web/.env', 'A=1\n');
  chmodSync(join(root, 'apps/web/.env'), 0o600);
  const opened = readEnv(root, 'apps/web/.env');
  const saved = writeEnv(root, 'apps/web/.env', 'A=2\nB=3\n', opened.version);
  assert.equal(readFileSync(join(root, 'apps/web/.env'), 'utf8'), 'A=2\nB=3\n');
  assert.equal(statSync(join(root, 'apps/web/.env')).mode & 0o777, 0o600);
  assert.equal(saved.version, readEnv(root, 'apps/web/.env').version);
  assert.deepEqual(readdirSync(join(root, 'apps/web')), ['.env'], 'nothing left beside it');

  // the file changed on disk since it was opened: nothing is written, and the version now there comes back
  writeFileSync(join(root, 'apps/web/.env'), 'A=from-elsewhere\n');
  assert.throws(() => writeEnv(root, 'apps/web/.env', 'A=mine\n', saved.version), (e: unknown) => e instanceof EnvError && e.status === 409 && e.version === readEnv(root, 'apps/web/.env').version);
  assert.equal(readFileSync(join(root, 'apps/web/.env'), 'utf8'), 'A=from-elsewhere\n');
  assert.throws(() => writeEnv(root, 'apps/web/.env', 42, saved.version), code(400));
  assert.throws(() => writeEnv(root, 'apps/web/.env', 'X='.padEnd(300 * 1024, 'x'), readEnv(root, 'apps/web/.env').version), code(413));
  assert.throws(() => writeEnv(root, '../outside/.env', 'SECRET=mine\n', 'x'), code(400));
  assert.equal(readFileSync(join(outside, '.env'), 'utf8'), 'SECRET=outside\n');
});

test('the panel edits a .env line by line without changing what nobody touched', () => {
  const sandbox: Record<string, any> = {};
  runInNewContext(readFileSync(new URL('../web/env-lines.js', import.meta.url), 'utf8'), sandbox);
  const { parse, serialize } = sandbox.EnvLines as { parse: (t: string) => any; serialize: (d: any) => string };
  const text = '# Database\nDATABASE_URL = "postgres://u:p@localhost/db"  # local\n\nexport API_KEY=abc\nWEIRD LINE\nEMPTY=\n';
  const doc = parse(text);
  // Array.from: arrays made inside the sandbox have its own prototype
  assert.deepEqual(Array.from(doc.rows, (r: any) => r.kind), ['comment', 'var', 'blank', 'var', 'other', 'var']);
  assert.deepEqual(Array.from(doc.rows.filter((r: any) => r.kind === 'var'), (r: any) => [r.key, r.value]), [['DATABASE_URL', ' "postgres://u:p@localhost/db"  # local'], ['API_KEY', 'abc'], ['EMPTY', '']]);
  assert.equal(serialize(doc), text, 'untouched, it round-trips exactly');

  doc.rows[3].value = 'xyz';
  doc.rows[5].removed = true;
  doc.rows.push({ kind: 'var', key: 'NEW', value: '1', exported: false });
  assert.equal(serialize(doc), '# Database\nDATABASE_URL = "postgres://u:p@localhost/db"  # local\n\nexport API_KEY=xyz\nWEIRD LINE\nNEW=1\n', 'only the edited and new lines are written afresh');

  for (const t of ['A=1', 'A=1\r\nB=2\r\n', '', '\n', '# only a comment']) assert.equal(serialize(parse(t)), t, JSON.stringify(t));
  assert.equal(serialize(Object.assign(parse(''), { rows: [{ kind: 'var', key: 'A', value: '1' }] })), 'A=1\n', 'a first variable in an empty file');
  assert.equal(parse('KEY="line one\nline two"\n').multiline, true, 'a value over several lines is left to the text editor');
  assert.equal(parse('KEY="one line"\nB=\'x\'\n').multiline, false);
});
