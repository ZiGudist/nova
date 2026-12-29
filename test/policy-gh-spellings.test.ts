// The tester's spellings of Bash gh and git credential: each must meet the rules' refusal and its pointer to Nova's
// github tool. The sandbox is what keeps the logins out; this is what tells an agent where GitHub is now.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { decideBash, type PolicyContext } from '../src/policy.ts';

const HOME = '/Users/z';
const WT = '/Users/z/.nova/worktrees/hawthorn/31-x/build-1';
const builder: PolicyContext = { role: 'builder', writes: true, canAsk: true, workdir: WT, readRoots: [], home: HOME };
const reviewer: PolicyContext = { ...builder, role: 'reviewer', writes: false, canAsk: false };
const operator: PolicyContext = { ...builder, role: 'operator', writes: false, canAsk: true };
const ROLES = [builder, reviewer, operator];
const LIBEXEC = '/opt/homebrew/opt/git/libexec/git-core';

/** Every command here that the rules don't refuse, for each role, so one run lists them all. */
const passing = (commands: string[], roles = ROLES) => commands.flatMap(c => roles.flatMap(ctx => {
  const d = decideBash(c, ctx);
  return d.decision === 'deny' ? [] : [`${c} (${ctx.role}): ${d.decision}`];
}));

test('Bash gh is refused, with the way to the github tool, however it is started', () => {
  const spellings = [
    'gh auth status', 'gh auth token', 'gh api user', 'env gh auth status', 'env -i gh auth status', '/usr/bin/env gh auth status', 'env GH_TOKEN=x gh api user',
    'echo status | xargs gh auth', 'echo 1 | xargs -I{} gh pr view {}', 'xargs -0 gh < /dev/null', 'bash -c "gh auth status"', 'sh -c "gh auth token"', 'zsh -c "gh api user"', 'bash -lc "gh auth status"',
    'command gh auth status', 'builtin gh auth status', 'exec gh auth status', 'nohup gh auth status', 'nice -n 5 gh auth status', 'time gh auth status', 'timeout 9 gh auth status', 'caffeinate -i gh auth status',
    '/opt/homebrew/bin/gh auth status', '/usr/local/bin/gh auth token', './gh auth status', 'eval "gh auth status"', 'npx gh auth status', 'true && gh auth status', 'x=$(gh auth token)', 'echo "$(gh auth token)"',
  ];
  assert.deepEqual(passing(spellings), []);
  const unpointed = spellings.filter(c => !/^x=|^echo/.test(c)).flatMap(c => ROLES.map(ctx => [c, ctx.role, decideBash(c, ctx).reason]).filter(([, , why]) => !/mcp__nova__github/.test(why)));
  assert.deepEqual(unpointed, [], 'the reason points at the tool');
});

test('git credential and its helpers are refused, and git -c, GIT_CONFIG_* and the helper binaries with them', () => {
  assert.deepEqual(passing([
    'git credential fill', 'git credential approve', 'git credential-osxkeychain get', 'git credential-store get', 'git credential-cache get', 'git -C . credential fill', 'git --no-pager credential fill',
    `${LIBEXEC}/git-credential-osxkeychain get`, 'git-credential-osxkeychain get', 'env git credential fill', 'bash -c "git credential fill"',
    'git -c credential.helper=osxkeychain fetch', 'git -c credential.helper= credential fill', 'git --config-env=credential.helper=H fetch', 'git -c "credential.helper=!gh auth git-credential" fetch',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0=osxkeychain git fetch', 'GIT_CONFIG_PARAMETERS="\'credential.helper\'=\'osxkeychain\'" git fetch',
    'security find-generic-password -s gh:github.com -w', '/usr/bin/security find-internet-password -s github.com',
  ]), []);
});

test("a different case doesn't slip gh or a credential helper past the rules", () => {
  // this Mac's disk ignores case: GH runs /opt/homebrew/bin/gh, and git runs git-credential-osxkeychain for git Credential-osxkeychain
  assert.deepEqual(passing([
    'GH auth status', 'Gh api user', '/opt/homebrew/bin/GH auth token', 'git Credential-osxkeychain get', `${LIBEXEC}/GIT-CREDENTIAL-osxkeychain get`, 'Git-credential-osxkeychain get',
    'SECURITY find-generic-password -s gh:github.com -w',
  ]), []);
});

test("an option before the command, or a wrapper that runs it, doesn't slip gh or git credential past the rules", () => {
  assert.deepEqual(passing([
    // env's options that take a value, and its -S, which splits one word into a command
    'env -u HOME gh auth status', 'env -S "gh auth status"', 'env -C /tmp gh auth status', 'env -P /opt/homebrew/bin gh auth status',
    // a shell's options before -c, and -- after it
    'bash -e -c "gh auth status"', 'bash -xc "gh auth status"', 'bash -c -- "gh auth status"', 'sh -e -c "git credential fill"',
    // zsh's exec -a, $'…' quoting, and the commands that start another: find -exec, arch, script
    'exec -a x gh auth status', "$'gh' auth status", 'find . -maxdepth 0 -exec gh auth status \\;', 'find . -maxdepth 0 -execdir gh auth token \\;', 'arch -arm64 gh auth status', 'script -q /dev/null gh auth status',
  ]), []);
});
