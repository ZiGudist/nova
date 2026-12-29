// Nova's github tool. Agents' shells have no GitHub login, so they reach GitHub through Nova: gh runs here, in Nova's
// own process and outside the sandbox, with arguments the rules judged (policy.ts ghDecision). Reads run at once. A
// write becomes an approval for the owner; once they approve, Nova itself runs exactly that command once and hands the output
// to the agent that asked. gh never runs in an agent's worktree, never through a shell, and never with Nova's keys in
// its environment.
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { ApprovalRow } from './db.ts';
import type { Harness } from './harness.ts';
import { HARNESS, NOVA } from './mailbox.ts';
import { deniedLine, GH_READ } from './eventlog.ts';
import { GH_REPO, GITHUB_ONLY, ghDecision, ghFill } from './policy.ts';
import { stepLabel } from './steps.ts';
import { ownerName } from './owner.ts';

/** The tool's name as agents and the rules hook see it. */
export const GITHUB_TOOL = 'mcp__nova__github';
/** How much output a tool result carries; past this the whole output goes to a file. */
export const OUTPUT_CAP = 30_000;
const TIMEOUT_MS = 3 * 60_000;

/** One gh call as an agent asks for it and as an approval keeps it: gh's arguments, and the repository it works on. */
export interface GhCall { args: string[]; repo?: string | null }
export interface GhResult { code: number | null; stdout: string; stderr: string; timedOut: boolean }
/** Runs gh with these arguments; tests pass a fake. */
export type GhRunner = (argv: string[], opts: { cwd: string; env: Record<string, string>; timeoutMs: number }) => Promise<GhResult>;

/** gh itself, started without a shell, its input closed, killed when it runs past the time limit. */
export const execGh: GhRunner = (argv, o) => new Promise(resolve => {
  const child = execFile('gh', argv, { cwd: o.cwd, env: o.env, timeout: o.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
    const e = err as (Error & { code?: number | string | null; killed?: boolean }) | null;
    const timedOut = !!e?.killed && e.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
    const why = e?.code === 'ENOENT' ? 'gh is not installed where Nova looks for it' : e && typeof e.code === 'string' ? e.message : '';
    resolve({ code: e ? (typeof e.code === 'number' ? e.code : -1) : 0, stdout: String(stdout ?? ''), stderr: `${stderr ?? ''}${why ? `\n${why}` : ''}`, timedOut });
  });
  child.stdin?.end();
});

// the groups whose commands take the repository as -R
const REPO_FLAG = new Set(['pr', 'issue', 'run', 'workflow', 'release', 'label', 'cache', 'ruleset']);
const SEARCH_IN_REPO = new Set(['code', 'issues', 'prs', 'commits']);

/** gh's argv and what Nova adds to its environment: the repository goes in as -R, as gh api's GH_REPO, or as gh repo view's argument. */
export function ghInvocation(c: GhCall): { argv: string[]; env: Record<string, string> } {
  const args = [...c.args], repo = c.repo ?? null;
  if (!repo) return { argv: args, env: {} };
  const [group = '', sub = ''] = args;
  if (group === 'api') return { argv: args, env: { GH_REPO: repo } };
  // the agent's own -R wins
  if (args.some(a => a === '-R' || a === '--repo' || a.startsWith('--repo=') || /^-R./.test(a))) return { argv: args, env: {} };
  if (REPO_FLAG.has(group) || (group === 'search' && SEARCH_IN_REPO.has(sub)) || (group === 'repo' && ['rename', 'autolink'].includes(sub))) {
    return { argv: [group, sub, '-R', repo, ...args.slice(2)], env: {} };
  }
  // gh repo view names its repository as an argument; without one, it would look for a checkout
  if (group === 'repo' && sub === 'view' && !args.slice(2).some((a, i) => !a.startsWith('-') && !(args[i + 1] ?? '').startsWith('-'))) {
    return { argv: [group, sub, repo, ...args.slice(2)], env: {} };
  }
  return { argv: args, env: {} };
}

const SAFE_WORD = /^[A-Za-z0-9_\-.,:/=@%+^]+$/;
const shellWord = (s: string) => (SAFE_WORD.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** The exact command Nova runs for a call, as the owner reads it on the approval card. */
export function ghCommandLine(c: GhCall): string {
  const { argv, env } = ghInvocation(c);
  return [...Object.entries(env).map(([k, v]) => `${k}=${shellWord(v)}`), 'gh', ...argv.map(shellWord)].join(' ');
}

// what gh needs from Nova's environment, and nothing else: `--jq env` would print the rest, Nova's keys included.
// XDG_CONFIG_HOME isn't passed, so gh's config (and its login) stays at ~/.config/gh
const PASSED = /^(HOME|USER|LOGNAME|LANG|LC_[A-Z]+|TZ|TMPDIR|GH_TOKEN|GITHUB_TOKEN|(HTTPS?|NO|ALL)_PROXY|(https?|no|all)_proxy|SSL_CERT_(FILE|DIR))$/;

/**
 * gh's PATH: the system's folders and Homebrew's, none of which an agent's shell writes. gh finds git, a browser and an
 * editor by PATH, so never the user folders toolPath() adds (~/Library/pnpm, ~/.local/bin, ~/.cargo/bin), which agents
 * write in, and where a program of theirs would run outside the sandbox as the owner.
 */
export const GH_PATH = '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin';

// every hook event in git 2.56's githooks(5)
const GIT_HOOK_EVENTS = ['applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit', 'pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'pre-rebase', 'post-checkout', 'post-merge', 'pre-push', 'pre-receive', 'update', 'proc-receive', 'post-receive', 'post-update', 'reference-transaction', 'push-to-checkout', 'pre-auto-gc', 'post-rewrite', 'sendemail-validate', 'fsmonitor-watchman', 'p4-changelist', 'p4-prepare-changelist', 'p4-post-changelist', 'p4-pre-submit', 'post-index-change'];

/**
 * Settings for every git gh starts, against what a repository's own config (or a file it includes) can make git run as
 * the owner on a push or fetch. GIT_CONFIG_COUNT/KEY/VALUE is git's command scope, read after the repository's config, so
 * these win; gh's own `-c credential…helper=!gh auth git-credential` comes after them, so gh still signs in. Nova's gh
 * never runs in a checkout and every option that names one is refused (policy.ts GH_LOCAL): this is the second line.
 */
export const GH_GIT_CONFIG: [key: string, value: string][] = [
  // no hooks: none from a hooks folder (as Nova's own git, shell.ts withoutHooks), and none set in config
  // (hook.<name>.command and .event, git 2.5x), which core.hooksPath doesn't reach; .enabled=false stops every hook for an event
  ['core.hooksPath', '/dev/null'],
  ...GIT_HOOK_EVENTS.map((e): [string, string] => [`hook.${e}.enabled`, 'false']),
  ['core.fsmonitor', 'false'], // an fsmonitor program
  ['core.sshCommand', 'ssh'], // git's own ssh, found on gh's PATH, never a command the repository names
  ['core.askPass', ''], // git skips an empty askpass; GIT_ASKPASS and SSH_ASKPASS aren't passed, and GIT_TERMINAL_PROMPT is 0
  ['credential.helper', ''], // an empty helper clears every one set before it, the repository's `!command` included
  ['protocol.ext.allow', 'never'], // ext:: runs any command, and a repository can allow it or route a remote to it
  ['protocol.file.allow', 'never'], // a local remote runs remote.<name>.uploadpack or receivepack here, as the repository says
  ['protocol.git.allow', 'never'], // git:// runs core.gitProxy, where the first setting wins, so no later one overrides it
  ['push.gpgSign', 'false'], // a signed push runs gpg.program
  ['core.alternateRefsCommand', '/usr/bin/true'], // a fetch runs it for each alternate the repository lists
];

/**
 * The only protocols gh's git may use: GitHub's own. git then ignores every protocol.*.allow setting, so a repository
 * can't allow another one, or send a remote to a helper program (remote.<name>.vcs, `<helper>::` URLs, git-remote-<helper>).
 */
export const GH_GIT_PROTOCOLS = 'https:ssh';

/**
 * gh's environment. GH_HOST, GH_CONFIG_DIR and GH_REPO never come from outside (Nova sets GH_REPO for gh api itself); gh
 * never prompts, colours or checks for updates; its browser and editor are /usr/bin/false and its pager /bin/cat, named
 * whole so nothing is looked up on PATH; and git, which gh runs to look for a checkout, looks no further up than `ceiling`
 * and takes GH_GIT_CONFIG and GH_GIT_PROTOCOLS. gh's cache, state and data (run logs it unzips, gh api --cache answers)
 * go in `own`, a folder of Nova's that no agent writes, never in ~/.cache, where an agent's link would have gh write
 * through it.
 */
export function ghEnv(ceiling: string, base: NodeJS.ProcessEnv = process.env, own: string = join(base.HOME ?? homedir(), '.nova', 'github')): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && PASSED.test(k)) env[k] = v;
  const git: Record<string, string> = { GIT_CONFIG_COUNT: String(GH_GIT_CONFIG.length) };
  GH_GIT_CONFIG.forEach(([k, v], i) => { git[`GIT_CONFIG_KEY_${i}`] = k; git[`GIT_CONFIG_VALUE_${i}`] = v; });
  return {
    ...env, PATH: GH_PATH, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_SPINNER_DISABLED: '1',
    GH_PAGER: '/bin/cat', PAGER: '/bin/cat', GH_BROWSER: '/usr/bin/false', BROWSER: '/usr/bin/false',
    GH_EDITOR: '/usr/bin/false', EDITOR: '/usr/bin/false', VISUAL: '/usr/bin/false',
    XDG_CACHE_HOME: join(own, 'cache'), XDG_STATE_HOME: join(own, 'state'), XDG_DATA_HOME: join(own, 'data'),
    GIT_TERMINAL_PROMPT: '0', GIT_CEILING_DIRECTORIES: ceiling, GIT_ALLOW_PROTOCOL: GH_GIT_PROTOCOLS, ...git,
  };
}

const TOKEN = /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;

/**
 * What an agent is handed of gh's output: all of it up to OUTPUT_CAP characters. Past that, the whole output goes to a
 * new file under `filesIn` (a folder made for it, so nothing an agent put there is written through), and the result
 * shows its start and end and says where the file is.
 */
export function ghOutput(r: GhResult, filesIn: string = tmpdir()): string {
  let text = r.stdout;
  if (r.stderr.trim()) text += `${text && !text.endsWith('\n') ? '\n' : ''}[stderr]\n${r.stderr}`;
  text = text.replace(TOKEN, '[a GitHub token, hidden]');
  const end = r.timedOut ? `[stopped by Nova after ${TIMEOUT_MS / 60_000} minutes]` : r.code === 0 ? '' : `[gh exited with ${r.code}]`;
  if (text.length <= OUTPUT_CAP) return [text.trimEnd() || '(no output)', end].filter(Boolean).join('\n');
  const file = join(mkdtempSync(join(filesIn, 'nova-github-')), 'output.txt');
  writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
  const head = text.slice(0, 8_000), tail = text.slice(-20_000);
  return [
    head, `[… ${text.length - head.length - tail.length} characters left out here …]`, tail, ...(end ? [end] : []),
    '', `The whole output (${Math.round(text.length / 1024)} KB) is in ${file}: Read it with offset and limit, or Grep it.`,
  ].join('\n');
}

/** Who calls the tool, for its rules and for where its answers go. */
export interface GitHubCaller {
  address: string;
  /** Its role: the scout gets only searches and GET reads. */
  role: string;
  /** Whether its writes become approvals for the owner; otherwise they are refused. */
  canAsk: boolean;
  /** The repository gh works on when a call names none: the job's or the project's. */
  repo?: string | null;
  jobId?: number | null;
  /** A task step's id: its approvals' answers resume the step. */
  stepId?: number | null;
  /** Where long output is saved: the temp folder, or the agent's own folder when it reads nowhere else (the scout). */
  filesIn?: string;
}

const ok = (text: string) => ({ content: [{ type: 'text' as const, text }] });
const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });
/**
 * A refused call as the activity log keeps it: the call's label and the kind of reason, as the runtime logs a refused
 * call (src/eventlog.ts deniedLine). Never gh's arguments, which the agent wrote.
 */
const deniedRow = (input: unknown, reason: string) => deniedLine(stepLabel(GITHUB_TOOL, input) ?? 'Using a tool', reason);

/**
 * The GitHub owners a call names, lower-cased: the repository it works on, -R/--repo, gh api's repos/<owner>/… paths,
 * gh repo view/list's operands, and a search's --owner and repo:/org:/user:/owner: qualifiers.
 */
export function ownersNamed(args: string[], repo: string | null): string[] {
  const out = new Set<string>();
  const add = (s: string | undefined) => { const o = s?.split('/')[0]?.trim().toLowerCase(); if (o) out.add(o); };
  add(repo ?? undefined);
  args.forEach((a, i) => {
    if (a === '-R' || a === '--repo' || a === '--owner') add(args[i + 1]);
    else if (/^--(?:repo|owner)=/.test(a)) add(a.slice(a.indexOf('=') + 1));
    else if (/^-R./.test(a)) add(a.slice(2).replace(/^=/, ''));
    for (const m of a.matchAll(/(?:^|[\s/])repos\/([A-Za-z0-9-]+)\//g)) add(m[1]);
    for (const m of a.matchAll(/(?:^|[\s=+(])(?:repo|org|user|owner):([A-Za-z0-9-]+)/g)) add(m[1]);
  });
  if (args[0] === 'repo' && (args[1] === 'view' || args[1] === 'list')) for (const a of args.slice(2)) if (!a.startsWith('-')) add(a);
  return [...out];
}

/**
 * Each project is one organisation's work, so a project's agents never read the repositories of another of the owner's
 * projects' GitHub owners (a client's, another employer's). The owner named that is one, or null. Any other repository
 * (a library's, a public one) stays readable. A search that names no owner can still find what the owner's login sees:
 * only a GitHub token per organisation closes that.
 */
export function foreignOwner(cfg: Harness['cfg'], ownRepo: string, named: string[]): string | null {
  const own = ownRepo.split('/')[0].toLowerCase();
  const others = new Set(Object.values(cfg.projects).map(p => p.repo?.split('/')[0]?.toLowerCase()).filter((o): o is string => !!o && o !== own));
  return named.find(o => others.has(o)) ?? null;
}

export class GitHub {
  /** How gh is started; tests replace it so nothing reaches GitHub. */
  runner: GhRunner = execGh;
  private h: Harness;
  constructor(h: Harness) { this.h = h; }

  /**
   * gh's working directory: a folder of Nova's own, which no agent writes in, never an agent's worktree. It holds nothing
   * but gh's cache, state and data folders, so gh finds no checkout there.
   */
  private cwd(): string {
    const dir = join(this.h.home, 'github');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /** Runs one call and returns what the agent is shown. */
  async run(c: GhCall, filesIn?: string): Promise<string> {
    const { argv, env } = ghInvocation(c);
    const cwd = this.cwd();
    const r = await this.runner(argv, { cwd, env: { ...ghEnv(this.h.home, process.env, cwd), ...env }, timeoutMs: TIMEOUT_MS });
    return ghOutput(r, filesIn);
  }

  /** One call from an agent: a read runs, a write asks the owner, and the rest is refused. */
  async call(me: GitHubCaller, input: { args: string[]; repo?: string }) {
    const ids = { job: me.jobId ?? null, step: me.stepId ?? null, agent: me.address };
    if (input.repo !== undefined && !GH_REPO.test(input.repo)) return fail(`${GITHUB_ONLY}, not ${input.repo}. Nothing ran.`);
    // a search looks everywhere unless it is told where; everything else works on the agent's own repository by default
    const fallback = me.repo && GH_REPO.test(me.repo) && input.args[0] !== 'search' ? me.repo : null;
    const repo = input.repo ?? fallback;
    // a project's agents keep to their own organisation's repositories (foreignOwner)
    const foreign = me.repo ? foreignOwner(this.h.cfg, me.repo, ownersNamed(input.args, repo)) : null;
    if (foreign) {
      const why = `${foreign}'s repositories belong to another of ${ownerName()}'s projects; this one's agents read only ${me.repo!.split('/')[0]}'s`;
      this.h.store.event('denied', deniedRow(input, why), ids);
      return fail(`Refused, and nothing ran: ${why}.`);
    }
    // gh api would fill {owner} and {repo} from GH_REPO after the rules had read the words: Nova fills them first, the
    // rules judge what gh will send, and gh (and the owner's approval card) get the filled words
    const filled = ghFill(input.args, repo);
    if ('refused' in filled) {
      this.h.store.event('denied', deniedRow(input, filled.refused), ids);
      return fail(`Refused, and nothing ran: ${filled.refused}.`);
    }
    const call: GhCall = { args: filled.args, repo };
    const line = ghCommandLine(call);
    const d = ghDecision(call.args, { role: me.role, canAsk: me.canAsk });
    if (d.decision === 'deny') {
      this.h.store.event('denied', deniedRow(input, d.reason), ids);
      return fail(`Refused, and nothing ran: ${d.reason}.`);
    }
    if (d.decision === 'allow') {
      // the log says a read ran, never what it asked for (Store.event keeps github rows to these words, src/eventlog.ts)
      this.h.store.event('github', GH_READ, ids);
      return ok(`$ ${line}\n${await this.run(call, me.filesIn)}`);
    }
    // a private word on its way to a public repository is refused before any approval exists, so its writer rewrites it
    const leak = await this.h.publicGate.refuseWrite(call);
    if (leak) {
      this.h.store.event('denied', deniedRow(input, leak), ids);
      return fail(`Refused, and nothing ran: ${leak}.`);
    }
    const a = this.h.approvals.request({ agent: me.address, tool: GITHUB_TOOL, input: call.repo ? { args: call.args, repo: call.repo } : { args: call.args }, reason: d.reason, jobId: me.jobId, stepId: me.stepId, summary: line });
    return ok(`Needs ${ownerName()}'s approval (#${a.id}): ${d.reason}. It has NOT run. Once they approve, Nova runs \`${line}\` once, exactly as written, and ${me.stepId
      ? `resumes you with its output. Stop here and report status "waiting_approval" with approval_id ${a.id}.`
      : 'mails you its output. End your turn here.'}`);
  }

  /** The owner decided a write this tool asked for: if they approved, Nova runs it once; either way the agent hears what happened. */
  async decided(a: ApprovalRow): Promise<void> {
    if (a.tool !== GITHUB_TOOL || (a.status !== 'approved' && a.status !== 'rejected')) return;
    const asked = JSON.parse(a.input) as GhCall;
    // what Nova runs: the words the approval holds, already filled when Nova asked; an older one gets the same filling
    const filled = asked.repo && !GH_REPO.test(asked.repo) ? { refused: `${GITHUB_ONLY}, not ${asked.repo}` } : ghFill(asked.args, asked.repo);
    const call: GhCall = 'args' in filled ? { args: filled.args, repo: asked.repo } : asked;
    const line = ghCommandLine(call);
    let said: string, quiet = false;
    if (a.status === 'approved') {
      // an approval is used once: whoever marks it used runs it, and nothing runs it again
      if (Number(this.h.store.run("UPDATE approvals SET used = 1 WHERE id = ? AND status = 'approved' AND used = 0", a.id).changes) !== 1) return;
      this.h.store.changed('approvals');
      // the rules again, as they stand now: a call they refuse doesn't run, approved or not
      const d = 'refused' in filled ? { decision: 'deny', reason: filled.refused } : ghDecision(call.args);
      const leak = d.decision === 'deny' ? null : await this.h.publicGate.refuseWrite(call);
      if (d.decision === 'deny') said = `${ownerName()} approved #${a.id}, but Nova did not run \`${line}\`: ${d.reason}.`;
      // its command stays out of this: it holds what the gate just refused
      else if (leak) { said = `${ownerName()} approved #${a.id}, but Nova did not run it: ${leak}.`; quiet = true; }
      else {
        // the approval keeps the exact call; the log keeps its number and whose it was
        this.h.store.event('github', `ran #${a.id} for ${a.agent}`, { job: a.job_id, step: a.step_id, agent: a.agent });
        said = `${ownerName()} approved #${a.id} and Nova ran it: \`${line}\`\n\n${await this.run(call)}`;
      }
    } else said = `${ownerName()} rejected #${a.id}: \`${line}\`. It did not run.`;
    this.tell(a, said, quiet);
  }

  /**
   * Hands the answer to whoever asked: a task's step resumes with it; Nova gets it as mail, which the owner sees in the
   * chat and Nova reads in its next turn. A lead's or a git watcher's, asked before those went, has no one to hear it now.
   */
  private tell(a: ApprovalRow, said: string, quiet = false) {
    const h = this.h;
    if (a.step_id) return h.approvalReply(a.step_id, `${said}${a.status === 'approved' ? '\n\nCarry on.' : ' Carry on without it, or report status "blocked" if you can\'t.'}`);
    if (a.agent !== NOVA) return;
    h.mail.send({ from: HARNESS, to: NOVA, kind: 'approval', project: null, jobId: a.job_id, subject: quiet ? `Not run: #${a.id}` : `${a.status === 'approved' ? 'Ran' : 'Rejected'} #${a.id}: ${ghCommandLine(JSON.parse(a.input)).slice(0, 200)}`, body: said });
  }
}

/** The github tool, for an agent that used gh in its shell before: its shell has no GitHub login now. */
export function githubTools(h: Harness, me: GitHubCaller) {
  const scout = me.role === 'scout';
  const where = me.repo ? `repo defaults to ${me.repo} (searches excepted).` : 'Name the repository with repo: gh runs in an empty folder of Nova\'s, not in a checkout.';
  const writes = scout ? 'You get gh search and gh api GET reads of one REST endpoint, nothing else.'
    : !me.canAsk ? 'Writes (comments, edits, closing, re-runs, workflow runs, gh api POST/PATCH/DELETE…) are refused for your role.'
    : `A write (a comment, an edit, closing, a re-run, a workflow run, gh api POST/PATCH/DELETE…) becomes an approval for ${ownerName()} and does NOT run now: ${me.stepId ? 'stop and report status "waiting_approval" with its approval_id. Once they approve, Nova runs exactly that command once and resumes you with its output.' : 'end your turn. Once they decide, Nova runs exactly that command once if they approved, and mails you what happened.'}`;
  return [
    tool('github', [
      "Run GitHub's gh through Nova: your shell has no GitHub login, so gh there fails. args are gh's arguments without 'gh', one word per item, e.g. [\"pr\", \"view\", \"12\", \"--json\", \"title,state\"] or [\"run\", \"view\", \"123\", \"--log-failed\"]; nothing is passed through a shell, so don't quote.",
      `repo (owner/name) goes in as -R, or as GH_REPO for gh api; ${where} Nova fills gh api's {owner} and {repo} from it before anything runs; {branch} is refused (gh runs outside any checkout).`,
      `Reads run at once and return gh's output; past about 30 KB the whole output is saved to a file you can Read, and the result says where. ${writes}`,
      'Always refused: merging, sign-in and tokens, secrets and keys, extensions, aliases, config, clones, downloads, --web, --editor, another host than github.com (every repository, in repo, -R or an argument, is a plain owner/name), gh\'s own X-GH- headers, and anything that makes gh read or write a file here or work on a git checkout here (--body-file, --attach, -F key=@file, --input, --output, release assets, repo create --source/--remote/--push), long or short: put text in --body or -f key=value instead.',
      'Write each option on its own, like -X PUT: bundles such as -iX=PUT are refused.',
    ].join(' '),
      {
        args: z.array(z.string()).min(1).describe("gh's arguments without 'gh', one word per item"),
        repo: z.string().optional().describe('the GitHub repository, owner/name'),
      },
      async a => {
        try { return await h.github.call(me, a); } catch (e) { return fail(`github: ${String((e as Error).message ?? e)}`); }
      }),
  ];
}
