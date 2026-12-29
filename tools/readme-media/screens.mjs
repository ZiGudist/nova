// The scenes of the README's images. A real Nova serves its real pages, with no model and no agent: this script writes
// invented rows through Nova's own store and functions, presses the real buttons, and takes what the page shows. The
// words and numbers on the screens are invented. Only make.mjs loads this, after the guard has answered.
import { execFileSync } from 'node:child_process';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { hostname, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openChrome } from './browser.mjs';
import { EMAIL, inventedConfig, OWNER, writeStub, ZONE } from './invented.mjs';
import { writePng } from './png.mjs';

const MEDIA = fileURLToPath(new URL('../../docs/media/', import.meta.url));
const PROJECTS = { hawthorn: { label: 'Hawthorn', repo: 'sample/hawthorn' }, malvern: { label: 'Malvern', repo: 'sample/malvern' }, globex: { label: 'Globex', repo: 'sample/globex' } };

/** Width, height and scale: small enough to read at the width of a README, and sharp on a fine screen. */
const DEMO_VIEW = [1200, 750, 1.5], STILL_VIEW = [1200, 750, 2];

const freePort = () => new Promise(ok => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });

/** A throwaway checkout whose remote reads as the invented GitHub repository, while git fetches from a folder beside it. */
function inventedRepo(folder, key, repo) {
  const root = join(folder, key), path = join(root, 'project'), url = `https://github.com/${repo}.git`;
  mkdirSync(root, { recursive: true });
  const git = (cwd, ...a) => execFileSync('git', ['-c', `user.name=${OWNER}`, '-c', `user.email=${EMAIL}`, ...a], { cwd, stdio: 'pipe' });
  git(root, 'init', '-q', '-b', 'main', 'project');
  writeFileSync(join(path, 'package.json'), `{ "name": "${key}" }\n`);
  git(path, 'add', '-A');
  git(path, 'commit', '-qm', 'First commit');
  git(root, 'clone', '-q', '--bare', 'project', 'origin.git');
  git(path, 'remote', 'add', 'origin', url);
  git(path, 'config', `url.${join(root, 'origin.git')}.insteadOf`, url);
  git(path, 'fetch', '-q', 'origin');
  return path;
}

/** Stops with no image when a page shows anything real: the person's home folder, machine or name, or the throwaway path. */
function realDataCheck(home) {
  const { homedir, username } = userInfo();
  const reals = [homedir, home, hostname()].filter(Boolean).map(s => s.toLowerCase());
  const name = username.toLowerCase() === OWNER.toLowerCase() ? null : new RegExp(`\\b${username.replace(/[^\w-]/g, '')}\\b`, 'i');
  return async page => {
    const text = (await page.run("[document.body.innerText, ...[...document.querySelectorAll('input, textarea')].filter(e => e.offsetParent).map(e => e.value)].join('\\n')")).toLowerCase();
    for (const r of reals) if (text.includes(r)) throw new Error('A screen shows a real path or machine name, so no image was written.');
    if (name?.test(text)) throw new Error('A screen shows the name of the person who runs this, so no image was written.');
  };
}

const said = bytes => `${(bytes / 1_000_000).toFixed(2)} MB`;
function save(file, png) { mkdirSync(MEDIA, { recursive: true }); writeFileSync(join(MEDIA, file), png); console.log(`${file}: ${said(statSync(join(MEDIA, file)).size)}`); }

export async function makeImages({ home, config, only }) {
  const folder = join(home, 'invented');
  mkdirSync(folder, { recursive: true });
  mkdirSync(dirname(config), { recursive: true });
  const port = await freePort(), stub = writeStub(folder);
  const projects = Object.fromEntries(Object.entries(PROJECTS).map(([k, p]) => [k, { ...p, path: inventedRepo(folder, k, p.repo) }]));
  writeFileSync(config, JSON.stringify(inventedConfig({ port, stub, projects }), null, 2));

  const [{ loadConfig }, { Harness }, { Nova }, { loadToken, startServer }, { Settings }, { Phones }, { agentAddress, OWNER: ownerSays }] = await Promise.all(['config', 'harness', 'nova', 'server', 'settings', 'phone', 'mailbox'].map(m => import(`../../src/${m}.ts`)));
  const h = new Harness(loadConfig());
  if (h.cfg.claudePath !== stub) throw new Error("The config doesn't name the stand-in for claude, so nothing ran.");
  // the harness never starts: no loop runs, no poller reads GitHub, and no step goes to an agent
  h.tick = async () => {};
  const nova = new Nova(h), settings = new Settings(h);
  const server = startServer(h, nova, settings, port, undefined, new Phones(h.store));
  await new Promise(ok => server.once('listening', ok));
  // the accounts: a key by that shape only, for the page to say one is saved, with what it spent, and invented usage on the
  // login. None of it leaves the throwaway home
  const seconds = Math.floor(Date.now() / 1000);
  h.accounts.setKey('orbit-a', ['sk', 'ant', 'invented', 'for', 'the', 'pictures'].join('-'));
  h.accounts.save('orbit-b', { fiveHour: 0.18, sevenDay: 0.42, fiveHourResets: seconds + 2 * 3600, sevenDayResets: seconds + 4 * 86400, status: 'allowed', at: Date.now() });
  h.store.recordRun({ address: 'hawthorn/job0/expert', role: 'expert', jobId: null, stepId: null, account: 'orbit-a', startedAt: Date.now() - 600_000, costUsd: 3.2, turns: 40, inputTokens: null, outputTokens: null, cacheReadTokens: null, outcome: 'done', sessionId: null, resumedFrom: null });
  await settings.checkAuth('orbit-b');
  // with HOME the throwaway one, gh must have no login to show on any page
  if ((await settings.githubAuth()).login) throw new Error('gh answered with a real login, so no image was made.');
  const page = await openChrome(folder);
  const world = { h, ownerSays, agentAddress, page, url: `http://127.0.0.1:${port}/`, check: realDataCheck(home) };
  try {
    await page.send('Network.setExtraHTTPHeaders', { headers: { 'x-nova-token': loadToken(h.home) } });
    await page.send('Emulation.setTimezoneOverride', { timezoneId: ZONE });
    await page.send('Emulation.setLocaleOverride', { locale: 'en-US' });
    if (only.includes('hero')) await hero(world);
    if (only.includes('demo')) await demo(world);
    if (only.includes('stills')) await stills(world);
  } finally {
    await page.close();
    server.close();
    server.closeAllConnections();
  }
}

// ---------- the hero: Nova's sphere, turning ----------

const HERO_CSS = `html, body, .app, .main, .page, .wrap, .nova-hero, .nova-pair { background: transparent !important; }
  body * { visibility: hidden !important; }
  #novaSphere, #novaSphere * { visibility: visible !important; }
  #novaSphere { position: fixed !important; left: 16px !important; top: 16px !important; width: 216px !important; height: 216px !important; margin: 0 !important; }`;
/** The sphere's own frames, each a slow step on, with the last ones fading into the first so that its loop has no seam. */
async function hero({ page, url, check }) {
  await page.view(248, 248, 2);
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }, { name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await page.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
  await page.goto(url);
  await page.run(`document.head.append(Object.assign(document.createElement('style'), { textContent: ${JSON.stringify(HERO_CSS)} }))`);
  await page.until("document.querySelector('#novaSphere canvas')?.width === 432", 'the sphere at its size');
  await sleep(1500);
  await check(page);
  const FRAMES = 36, FADE = 8, STEP_MS = 330;
  const raw = [];
  for (let i = 0, t0 = Date.now(); i < FRAMES; i++) {
    await sleep(Math.max(0, t0 + i * STEP_MS - Date.now()));
    raw.push(await page.shot());
  }
  const { width, height } = raw[0], kept = FRAMES - FADE;
  const frames = raw.slice(0, kept).map((f, i) => {
    if (i >= FADE) return { rgba: f.rgba, delay: 90 };
    const late = raw[kept + i].rgba, mix = (i + 1) / (FADE + 1), rgba = Buffer.alloc(f.rgba.length);
    for (let k = 0; k < rgba.length; k++) rgba[k] = Math.round(late[k] * (1 - mix) + f.rgba[k] * mix);
    return { rgba, delay: 90 };
  });
  save('hero.png', writePng({ width, height, frames }));
  await page.send('Emulation.setDefaultBackgroundColorOverride', {});
}

// ---------- the world's rows, as Nova's own code leaves them ----------

const HAWTHORN_TASK = {
  project: 'hawthorn', title: 'Add a CSV export to the reports page', objective: 'Add a CSV export to the reports page, with the rows its filters show.', why: 'People copy the table by hand today.',
  done_when: ['The reports page has an Export CSV button', 'The file holds the rows the filters show, in the same order', 'npm test passes'],
  report: {
    summary: 'The reports page exports what its filters show. Tests first: each point has a test that failed before the change.',
    peak: 'Press Export CSV with a filter on: the file holds the filtered rows.', end: 'The reports page has an Export CSV button. Check the file opens in your spreadsheet.',
    points: ['test/reports-export.test.ts: the button shows', 'test/reports-export.test.ts: the rows match the filters', 'npm test'],
  },
  critic: { how: 'npm run dev, then the reports page', saw: 'With a filter on, the file held the 12 rows the table showed.' }, pr: 41,
  size: { files: ['src/reports/page.tsx', 'src/reports/csv.ts', 'test/reports-export.test.ts'], added: 118, removed: 6 },
};

/** An objective started as a person starts one, up to its expert's first step: job and step are real rows, and no agent runs. */
async function started(w, task) {
  const { h } = w;
  const o = await h.objectives.propose({ project: task.project, title: task.title, objective: task.objective, why: task.why, done_when: task.done_when });
  h.objectives.start(o.id, OWNER, false);
  return begun(w, o);
}
async function begun({ h, agentAddress }, o) {
  for (let i = 0; i < 400 && !h.store.get("SELECT id FROM jobs WHERE objective_id = ? AND phase = 'team'", o.id); i++) await sleep(25);
  const job = h.store.get('SELECT * FROM jobs WHERE objective_id = ? ORDER BY id DESC LIMIT 1', o.id);
  if (job?.phase !== 'team') throw new Error(`Objective #${o.id}'s job never got ready.`);
  const expert = h.store.steps(job.id)[0];
  return { o: h.objectives.get(o.id), job, expert, address: agentAddress(job.project, job.id, expert.key) };
}
/** Its expert at work, with the line a run keeps as it goes. */
function atWork({ h }, t, line, status) {
  h.store.updateStep(t.expert.id, { status: 'running' });
  h.store.agentState(t.address, { project: t.job.project, job_id: t.job.id, step_id: t.expert.id, role: 'expert', state: 'working', line, tool: null });
  if (status) h.status(t.job.id, status, t.address);
}
/** Its expert hands in its report, with each point's evidence: the checks run next. */
function handedIn({ h }, t, task) {
  h.store.updateStep(t.expert.id, { status: 'done', report: JSON.stringify({ status: 'done', summary: task.report.summary, peak: task.report.peak, end: task.report.end, checks: [{ command: 'npm test', cwd: '.', passed: true }],
    done_when: task.done_when.map((point, i) => ({ point, met: true, evidence: task.report.points[i] })) }) });
  h.store.agentState(t.address, { state: 'done', line: task.report.summary, tool: null });
  h.store.updateJob(t.job.id, { phase: 'verify', status: 'running' });
}
const JUDGED = '7c1e9a40b3d2f6a58e0c4d17f2ab96e31c5d8f07';
/** Its checks passed, and the critic has it. */
function criticReads({ h }, t) {
  h.store.updateJob(t.job.id, { review: JSON.stringify({ checks: [{ command: 'npm test', cwd: '.', passed: true }], judged: JUDGED }) });
  h.status(t.job.id, 'its checks passed; a critic reads its change');
}
/** The critic's read: each point met, and what its run of the app showed. */
function criticPassed({ h }, t, task) {
  const critic = { verdict: 'pass', points: task.done_when.map(() => ({ verdict: 'met', why: 'Its test passes, and the app does it.' })), findings: [], summary: 'It does what the brief asks.', judged: JUDGED, at: Date.now(), sentBack: false, reads: 1, app: { state: 'ran', how: task.critic.how, saw: task.critic.saw } };
  h.store.updateJob(t.job.id, { review: JSON.stringify({ checks: [{ command: 'npm test', cwd: '.', passed: true }], judged: JUDGED, critic }), phase: 'publish' });
}
/** Its pull request opens, and GitHub's read of it comes back green. */
function pullRequest(w, t, task, read = true) {
  const { h } = w, repo = PROJECTS[task.project].repo, url = `https://github.com/${repo}/pull/${task.pr}`;
  h.store.updateJob(t.job.id, { status: 'done', phase: 'done', pr_url: url });
  h.store.post(t.job.id, 'harness', 'artifact', `PR opened: ${url}`);
  if (read) gitHubReads(w, task.project, [{ task, job: t.job, url, branch: t.job.branch }]);
}
/** What Nova's read of GitHub leaves in its cache: the poller never runs here, so these are the rows it would hold. */
function gitHubReads({ h }, project, pulls, others = [], recent = []) {
  const now = new Date().toISOString(), check = name => ({ name, kind: 'run', state: 'success', url: null, detail: null });
  const open = pulls.map(({ task, job, url, branch, draft = false, checks = 'success', size = task.size ?? {} }) => ({
    number: task.pr, title: task.title, url, author: 'sample-owner', draft, createdAt: now, updatedAt: now, base: 'main', head: branch, headOid: JUDGED, fork: false, mergeable: 'MERGEABLE', mergeState: 'CLEAN', review: null,
    checks, failing: [], checkCount: 2, checkList: [check('test'), checks === 'pending' ? { ...check('typecheck'), state: 'pending' } : check('typecheck')], files: size.files ?? [], additions: size.added ?? 0, deletions: size.removed ?? 0, changedFiles: size.files?.length ?? 0, ours: true, nova: true, jobId: job.id, behindBy: 0, reviews: [],
  }));
  h.pulls.cache.set(project, { project, repo: PROJECTS[project].repo, base: 'main', viewer: 'sample-owner', mergeMethod: 'SQUASH', baseOid: JUDGED, baseChecks: [check('test')], open: [...open, ...others], recent, at: Date.now() });
  h.store.changed('pulls');
}

// ---------- the demo: from a chat line to a pull request ----------

// a notice over the page hides what the picture is about, and each is gone a few seconds later in real use
const QUIET_CSS = '.toasts { display: none !important; }';
/** The dashboard, dark and with no motion, as the next frames need it: a person's own window, with its notices left out. */
async function dashboard({ page, url }, width, height, scale) {
  await page.view(width, height, scale);
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
  await page.goto(url);
  await page.run(`document.head.append(Object.assign(document.createElement('style'), { textContent: ${JSON.stringify(QUIET_CSS)} }))`);
  await page.until("document.getElementById('connText')?.textContent.startsWith('Live')", 'its live stream');
}
const pressByWords = async (page, within, words) => {
  await page.run(`[...document.querySelectorAll('${within} button')].find(b => b.textContent.trim() === ${JSON.stringify(words)}).id = 'pressThis'`);
  await page.click('#pressThis');
  await page.run("document.getElementById('pressThis')?.removeAttribute('id')");
};

async function demo(w) {
  const { h, page, ownerSays } = w, task = HAWTHORN_TASK;
  await dashboard(w, ...DEMO_VIEW);
  const frames = [], scenes = {};
  /** Holds what the page shows now, once it has drawn it, and notes where a scene starts. */
  const hold = async (ms, scene) => {
    await sleep(250);
    await w.check(page);
    const s = await page.shot();
    frames.push({ ...s, delay: ms });
    if (scene) scenes[scene] = frames.length - 1;
  };

  // Talk to Nova, as the dock's own button does: plain code answers it
  await page.click('#talkSwitch');
  await page.until("document.getElementById('dockWho')?.textContent === 'Nova'", 'Nova in the dock');
  await hold(1000, 'the chat');
  const words = 'On Hawthorn, add a CSV export to the reports page.';
  for (const n of [11, 22, 33, 44, words.length]) {
    await page.run(`(() => { const t = document.getElementById('sayText'); t.value = ${JSON.stringify(words.slice(0, n))}; autosize(t); })()`);
    await hold(n === words.length ? 800 : 130);
  }

  // sent, and what a turn of Nova's would leave: its reply, by no model here, and a real proposal
  await page.run("(() => { const t = document.getElementById('sayText'); t.value = ''; t.blur(); autosize(t, true); })()");
  h.store.say(ownerSays, words);
  await page.until(`document.getElementById('msgs')?.textContent.includes(${JSON.stringify(words)})`, 'the line in the chat');
  await hold(700);
  h.store.say('nova', 'The export fits beside the filter bar, and the page already holds the rows. Here is the objective. Press Start when it reads right.', { project: task.project }, 'reply');
  const o = await h.objectives.propose({ project: task.project, title: task.title, objective: task.objective, why: task.why, done_when: task.done_when });
  await page.until("[...document.querySelectorAll('#needsBox button')].some(b => b.textContent.trim() === 'Start')", 'its Start button');
  await hold(3200, 'the objective');

  // the person presses Start: the real button and the real route, and its expert's job really gets ready
  await pressByWords(page, '#needsBox', 'Start');
  const t = await begun(w, o);
  w.csv = t;
  atWork(w, t, 'Reading src/reports/page.tsx');
  await page.run("go('board')");
  await page.until("document.getElementById('board')?.textContent.includes('Reading src/reports/page.tsx')", 'its expert on the board');
  await hold(2200, 'the expert');

  // its thread: from here on its stage track moves on
  await page.run(`openThread('o${o.id}')`);
  await page.until("!!document.querySelector('#thBody .th-job')", 'its thread');
  for (const [line, status] of [['Writing a test that fails first', 'tests first: the failing test is written'], ['Running npm test', 'the export works, and the tests pass']]) {
    atWork(w, t, line, status);
    await page.until(`document.getElementById('thHead')?.textContent.includes(${JSON.stringify(status)}) && document.getElementById('thBody')?.textContent.includes(${JSON.stringify(line)})`, `the line "${line}"`);
    await hold(1800);
  }

  handedIn(w, t, task);
  await page.until("document.getElementById('thHead')?.textContent.includes('checks running')", 'its checks running');
  await page.until("!!document.querySelector('#thBody .th-proof')", 'its report');
  await page.run("document.querySelector('#thBody .th-job').scrollIntoView({ block: 'center' })");
  await hold(1800, 'the checks');
  criticReads(w, t);
  await page.until("document.getElementById('thHead')?.textContent.includes('a critic reads')", 'the critic at work');
  await page.run("document.querySelector('#thBody .th-job').scrollIntoView({ block: 'center' })");
  await hold(2400, 'the critic');
  criticPassed(w, t, task);
  pullRequest(w, t, task);
  await page.until(`document.getElementById('thHead')?.textContent.includes('Merge #${task.pr}')`, 'its Merge button');
  await page.until("document.querySelector('#thBody .th-proof')?.textContent.includes('Critic')", 'its proof');
  await page.run("document.querySelector('#thBody .th-proof').scrollIntoView()");
  await hold(6000, 'the pull request');

  save('demo.png', writePng({ width: frames[0].width, height: frames[0].height, frames, truecolor: true }));
  console.log(`demo.png's scenes, by frame: ${JSON.stringify(scenes)}`);
}

// ---------- the still screens ----------

const OTHER_TASKS = {
  digest: { project: 'malvern', title: 'Fix the time zone in the weekly digest', objective: 'Send the weekly digest at nine in each reader\'s own time zone.', done_when: ['A reader in Athens gets it at nine there', 'npm test passes'] },
  webhooks: { project: 'globex', title: 'Retry failed webhooks with a backoff', objective: 'Retry a failed webhook three times, waiting longer each time.', done_when: ['A webhook that fails twice arrives on its third try', 'npm test passes'], report: { summary: 'Failed webhooks retry with a backoff.', peak: 'test/webhooks-retry.test.ts', end: 'Failed webhooks retry three times.', points: ['test/webhooks-retry.test.ts', 'npm test'] }, critic: { how: 'npm run dev, then a webhook that fails twice', saw: 'The third try arrived.' }, pr: 18, size: { files: ['src/webhooks/retry.ts', 'test/webhooks-retry.test.ts'], added: 64, removed: 3 } },
  dates: { project: 'malvern', title: 'Replace the old date library', objective: 'Replace the old date library with the one the platform has.', done_when: ['No import of the old library is left', 'npm test passes'], report: { summary: 'The old library is gone.', peak: 'package.json', end: 'One dependency less.', points: ['grep finds no import', 'npm test'] }, critic: { how: 'npm run dev, then each page with a date', saw: 'Dates read as before.' }, pr: 27 },
  search: { project: 'hawthorn', title: 'Make the search page load faster', objective: 'Load the search page\'s results after its first paint.', done_when: ['The page paints before its results load', 'npm test passes'] },
};

/** A task that came all the way to its pull request. */
async function finished(w, task, read) {
  const t = await started(w, task);
  atWork(w, t, 'Reading the code');
  handedIn(w, t, task);
  criticReads(w, t);
  criticPassed(w, t, task);
  pullRequest(w, t, task, read);
  return t;
}

/** The board's other work, one of each state. */
async function restOfTheWorld(w) {
  const { h } = w;
  if (!w.csv) w.csv = await finished(w, HAWTHORN_TASK);
  atWork(w, await started(w, OTHER_TASKS.digest), 'Running npm test', 'the failing test is written; fixing the send time');
  const hooks = await finished(w, OTHER_TASKS.webhooks, false);
  const url = `https://github.com/${PROJECTS.globex.repo}/pull/${OTHER_TASKS.webhooks.pr}`;
  gitHubReads(w, 'globex', [{ task: OTHER_TASKS.webhooks, job: hooks.job, url, branch: hooks.job.branch, checks: 'pending' }], [{ ...teammatePull(PROJECTS.globex.repo) }]);
  const dates = await finished(w, OTHER_TASKS.dates, false);
  h.store.run("UPDATE objectives SET status = 'merged', finished_at = ? WHERE id = ?", Date.now(), dates.o.id);
  const now = new Date().toISOString();
  gitHubReads(w, 'malvern', [], [], [{ number: OTHER_TASKS.dates.pr, title: OTHER_TASKS.dates.title, url: `https://github.com/${PROJECTS.malvern.repo}/pull/${OTHER_TASKS.dates.pr}`, state: 'MERGED', at: now, author: 'sample-owner', base: 'main', head: dates.job.branch, ours: true, failing: [] }]);
  await h.objectives.propose({ project: OTHER_TASKS.search.project, title: OTHER_TASKS.search.title, objective: OTHER_TASKS.search.objective, done_when: OTHER_TASKS.search.done_when });
}
const teammatePull = repo => ({
  number: 16, title: 'Fix the footer links', url: `https://github.com/${repo}/pull/16`, author: 'river-sample', draft: false, createdAt: new Date(Date.now() - 86400_000).toISOString(), updatedAt: new Date(Date.now() - 7200_000).toISOString(), base: 'main', head: 'fix-footer', headOid: JUDGED, fork: false, mergeable: 'MERGEABLE', mergeState: 'BLOCKED',
  review: 'REVIEW_REQUIRED', checks: 'success', failing: [], checkCount: 1, checkList: [{ name: 'test', kind: 'run', state: 'success', url: null, detail: null }], files: ['web/footer.html'], additions: 4, deletions: 4, changedFiles: 1, ours: false, nova: false, jobId: null, behindBy: 3, reviews: [],
});

async function stills(w) {
  const { page } = w, csv = HAWTHORN_TASK;
  await restOfTheWorld(w);
  await dashboard(w, ...STILL_VIEW);
  const shot = async file => {
    await sleep(500);
    await w.check(page);
    const s = await page.shot();
    save(file, writePng({ width: s.width, height: s.height, frames: [{ rgba: s.rgba, delay: 0 }], truecolor: true }));
  };
  await page.run("go('board')");
  await page.until("document.getElementById('board')?.textContent.includes('Fix the time zone')", 'the board');
  await shot('board.png');
  await page.run(`openThread('o${w.csv.o.id}')`);
  await page.until("document.querySelector('#thBody .th-proof')?.textContent.includes('Critic')", 'its proof');
  await page.run("document.querySelector('#thBody .th-proof').scrollIntoView()");
  await shot('thread.png');
  await page.run('closeThread()');
  await page.run("go('pulls')");
  await page.until(`document.getElementById('pulls')?.textContent.includes(${JSON.stringify(csv.title)})`, 'the pull requests');
  await shot('pull-requests.png');
  await page.run("location.hash = '#settings/accounts'");
  await page.until("document.getElementById('paneAccounts')?.textContent.includes('Orbit B')", 'the accounts');
  await page.run("document.getElementById('projBox').style.display = 'none'");
  await shot('accounts.png');
}
