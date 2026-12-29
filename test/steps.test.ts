import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { loadRoles } from '../src/roles.ts';
import { HIDDEN, STEP_MAX, THOUGHT_MAX, parseSteps, redact, reportSteps, stepLabel, stepsOf, thoughtLine, type Step } from '../src/steps.ts';
import { browserTools, novaTools } from '../src/tools.ts';
import { BROWSER_ACTIONS } from '../src/browser.ts';

const home = '/Users/sam';
const places = {
  projects: [
    { name: 'orbit_app', path: '/Applications/Projects/Personal/orbit_app' },
    { name: 'globex.io', path: '/Applications/Projects/Personal/globex.io' },
    { name: 'nova', path: '/Applications/Projects/Personal/nova' },
  ],
  home, cwd: `${home}/.nova/nova`,
};
const M = '/Applications/Projects/Personal/orbit_app';
const label = (tool: string, input: unknown = {}) => stepLabel(tool, input, places);

// secrets of every shape the redactor knows, each one made up
const SECRETS = {
  anthropic: 'sk-ant-api03-Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0LzXcVbNm',
  openai: 'sk-proj-4f8Ks9Dm2Lq7Wn3Xp6Rt1Yv5Zb0Hc',
  stripe: 'sk_live_51HxYzAbCdEfGh12345678',
  githubPat: 'ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8',
  githubOauth: 'gho_16C7e42F292c6912E7710c838347Ae178B4a',
  githubFine: 'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
  slack: 'xoxb-123456789012-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx',
  aws: 'AKIAIOSFODNN7EXAMPLE',
  jwt: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
  hex: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  base64: 'q3Vx9LmZ0aKdP7sR2tYw8Nf4Hj6Gb1Ce5Uo+Ti/Xk==',
  awsSecret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
};

test("every tool Nova has gets its own label, not the generic one", () => {
  const roles = loadRoles();
  const fake = { cfg: { projects: {} } } as any;
  const names = [
    ...roles.get('nova')!.tools,
    ...novaTools(fake, {}).map(t => `mcp__nova__${t.name}`),
    ...browserTools(fake, { address: 'demo/job1/expert', label: 'Demo job 1' }).map(t => `mcp__nova__${t.name}`),
  ];
  assert.ok(names.length >= 20, 'the role card and the nova server were both read');
  for (const n of names) {
    const l = label(n, { action: 'snapshot' });
    assert.ok(l && !l.startsWith('Using '), `${n} has a label of its own (got ${l})`);
    assert.ok(l.length <= STEP_MAX, n);
  }
  for (const action of BROWSER_ACTIONS) assert.ok(!label('mcp__nova__browser', { action })!.startsWith('Using '), action);
});

test('labels read as plain words, from the call\'s input', () => {
  const cases: [string, unknown, string][] = [
    ['Read', { file_path: '/Applications/Projects/Personal/nova/src/policy.ts' }, 'Reading src/policy.ts in nova'],
    ['Read', { file_path: `${home}/notes/today.md` }, 'Reading ~/notes/today.md'],
    ['Read', { file_path: 'README.md' }, 'Reading ~/.nova/nova/README.md'],
    ['Grep', { pattern: 'quillfeather', path: M }, 'Searching orbit_app for "quillfeather"'],
    ['Grep', { pattern: 'TODO' }, 'Searching for "TODO"'],
    ['Glob', { pattern: '**/*.ts', path: `${M}/src` }, 'Finding files like "**/*.ts" in src in orbit_app'],
    ['TodoWrite', { todos: [{ content: 'secret plan' }] }, 'Updating its to-do list'],
    ['WebFetch', { url: 'https://example.com/a/b?q=1', prompt: 'summarize' }, 'Reading example.com'],
    ['WebSearch', { query: 'claude code hooks' }, 'Searching the web for "claude code hooks"'],
    ['mcp__nova__job_status', { job_id: 3 }, 'Checking job 3'],
    ['mcp__nova__read_board', { job_id: 3 }, "Reading job 3's board"],
    ['mcp__nova__list_jobs', { project: 'orbit_app' }, "Listing orbit_app's jobs"],
    ['mcp__nova__list_jobs', {}, 'Listing the jobs'],
    ['mcp__nova__read_mail', {}, 'Reading its mail'],
    ['mcp__nova__send_mail', { to: 'globex.io/lead.personal', subject: 'Use the dev branch', body: 'long body' }, 'Mailing the globex.io lead: "Use the dev branch"'],
    ['mcp__nova__answer_lead', { to: 'globex.io/lead.personal', answer: 'yes' }, 'Passing your answer to the globex.io lead'],
    ['mcp__nova__give_objective', { project: 'hawthorn', title: 'x', objective: 'y', done_when: ['z'] }, 'Proposing an objective for hawthorn'],
    ['mcp__nova__cancel_job', { job_id: 7 }, 'Cancelling job 7'],
    ['mcp__nova__approvals', {}, 'Checking the approvals waiting for you'],
    ['mcp__nova__merge_when_green', { project: 'nova', pr_number: 12, owner_said: 'merge it when green' }, 'Ordering #12 merged once its checks pass'],
    ['mcp__nova__github', { args: ['issue', 'comment', '9', '-b', 'secret words'] }, 'Asking GitHub'],
    ['mcp__nova__artifact', { action: 'read', url: 'https://claude.ai/artifact/abc' }, 'Reading an artifact'],
    ['mcp__nova__artifact', { action: 'list' }, 'Listing your artifacts'],
    ['mcp__nova__connector', { service: 'slack', action: 'call', tool: 'send_message', arguments: { text: 'secret words' }, owner_said: 'post it' }, 'Asking Slack'],
    ['mcp__nova__connector', { service: ' Linear ', action: 'tools' }, "Looking at Linear's tools"],
    ['mcp__nova__connector', { service: 'google-calendar', action: 'call', tool: 'list_events' }, 'Asking Google Calendar'],
    ['mcp__nova__connector', { service: 'acme-crm', action: 'call', tool: 'export_all' }, 'Asking a connector'],
    ['mcp__nova__connector', { service: 'acme-crm', action: 'tools' }, "Looking at a connector's tools"],
    ['mcp__nova__offer_choices', { question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }, 'Waiting for your choice'],
    ['mcp__nova__browser', { action: 'goto', url: 'https://user:pw@example.com/login?next=/x' }, 'Opening example.com in the browser'],
    ['mcp__nova__browser', { action: 'fill', element: '@e3', value: 'hunter2' }, 'Typing in the browser'],
  ];
  for (const [tool, input, want] of cases) assert.equal(label(tool, input), want, tool);
  assert.equal(stepLabel('', {}), null);
  assert.equal(stepLabel(undefined, {}), null);
});

test("the tools for Owner's go-ahead, stop and push have their own labels, with none of his words", () => {
  const said = `go ahead, and the deploy key is ${SECRETS.githubPat}`;
  const cases: [string, unknown, string][] = [
    ['mcp__nova__give_objective', { project: 'hawthorn', title: 'x', objective: 'y', done_when: ['z'], design: 'the plan', start_now: true, owner_said: said }, 'Starting an objective for hawthorn'],
    ['mcp__nova__give_objective', { project: 'hawthorn', title: 'x', objective: 'y', done_when: ['z'], start_now: false }, 'Proposing an objective for hawthorn'],
    ['mcp__nova__start_objective', { objective_id: 7, owner_said: said }, 'Starting objective #7'],
    ['mcp__nova__start_objective', { owner_said: said }, 'Starting an objective'],
    ['mcp__nova__stop_objective', { objective_id: 7, owner_said: said, reason: `not needed, ${SECRETS.anthropic}` }, 'Stopping objective #7'],
    ['mcp__nova__stop_objective', { objective_id: 'x', reason: 'not needed' }, 'Stopping an objective'],
    ['mcp__nova__push', { project: 'orbit_app', branch: 'feature/csv-export', owner_said: `push it ${SECRETS.githubPat}` }, 'Pushing feature/csv-export from orbit_app'],
    ['mcp__nova__push', { project: 'orbit_app', owner_said: 'push it' }, "Pushing orbit_app's current branch"],
    ['mcp__nova__push', { owner_said: 'push it' }, 'Pushing a branch'],
    ['mcp__nova__answer_lead', { to: 'globex.io/lead.personal', answer: 'Use the CSV writer.', whose: 'nova' }, 'Deciding a question for the globex.io lead'],
    ['mcp__nova__answer_lead', { to: 'globex.io/lead.personal', answer: 'yes', whose: 'owner' }, 'Passing your answer to the globex.io lead'],
  ];
  for (const [tool, input, want] of cases) assert.equal(label(tool, input), want, `${tool} ${JSON.stringify(input).slice(0, 60)}`);
  // a branch is free text: a secret in it is blanked like any other, and the label ends at the blank
  for (const branch of [`PASSWORD=hunter2xyz`, `fix/${SECRETS.githubPat}`, `${SECRETS.anthropic}-backup`, 'x'.repeat(5000)]) {
    const l = label('mcp__nova__push', { project: 'orbit_app', branch, owner_said: 'push' })!;
    assert.ok(l.startsWith('Pushing ') && l.length <= STEP_MAX, l);
    for (const leak of ['hunter2xyz', SECRETS.githubPat.slice(4, 16), SECRETS.anthropic.slice(14, 26)]) assert.ok(!l.includes(leak), `${l} hides ${leak}`);
  }
});

test("noting and dropping how Owner works shows the kind of note and where, never its text, his words, evidence or reason", () => {
  const said = `always do this, the key is ${SECRETS.githubPat}`;
  const cases: [string, unknown, string][] = [
    ['mcp__nova__remember', { kind: 'rule', text: `Use ${SECRETS.anthropic} for tests.`, project: 'orbit_app', owner_said: said }, 'Noting one of your rules on orbit_app'],
    ['mcp__nova__remember', { kind: 'habit', text: 'Ask before adding a dependency.', evidence: `twice he said no, ${SECRETS.aws}` }, 'Noting a habit of yours'],
    ['mcp__nova__forget', { id: 4, owner_said: said }, 'Dropping note #4'],
    ['mcp__nova__forget', { reason: `wrong, ${SECRETS.slack}` }, 'Dropping a note'],
  ];
  for (const [tool, input, want] of cases) assert.equal(label(tool, input), want, `${tool} ${JSON.stringify(input).slice(0, 60)}`);
});

test('a tool without a label of its own is named, with nothing from its input', () => {
  const l = label('mcp__claude_ai_Slack__slack_send_message', { channel: '#secret-plans', text: `ship it ${SECRETS.slack}` });
  assert.equal(l, 'Using slack send message (Slack)');
  assert.equal(label('Frobnicate', { file_path: `${M}/.env`, token: SECRETS.anthropic }), 'Using Frobnicate');
  assert.equal(label('Bash', { command: `curl -H "Authorization: Bearer ${SECRETS.githubPat}" https://api.github.com` }), 'Running a command');
});

test('a .env file is named and placed, and nothing inside it ever shows', () => {
  assert.equal(label('Read', { file_path: `${M}/.env` }), 'Reading the .env in orbit_app');
  assert.equal(label('Read', { file_path: `${M}/apps/web/.env.local` }), 'Reading the .env.local in orbit_app/apps/web');
  assert.equal(label('Read', { file_path: `${home}/side/.env.production` }), 'Reading the .env.production in ~/side');
  assert.equal(label('Grep', { pattern: 'DATABASE_URL', path: `${M}/.env` }), 'Searching the .env in orbit_app for "DATABASE_URL"');
  // what the file holds arrives as the tool's result, which a label never reads
  const steps = stepsOf({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: `${M}/.env` } }] } }, places);
  const result = stepsOf({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: `OPENAI_API_KEY=${SECRETS.openai}\nDB_PASSWORD=hunter2` }] } }, places);
  assert.deepEqual(steps.map(s => s.label), ['Reading the .env in orbit_app']);
  assert.deepEqual(result, []);
});

test("a long tool output never reaches a label, nor the agent's own text", () => {
  const fileContents = `// policy.ts\n${'export const x = 1;\n'.repeat(5_000)}const key = "${SECRETS.anthropic}";`;
  const run = [
    { type: 'assistant', message: { content: [{ type: 'text', text: `I will read it. ${SECRETS.jwt}` }, { type: 'tool_use', id: 'a', name: 'Read', input: { file_path: `${M}/src/policy.ts` } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text: fileContents }] }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b', name: 'Write', input: { file_path: `${M}/notes.md`, content: fileContents } }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'c', name: 'Grep', input: { pattern: 'x'.repeat(50_000), path: M } }] } },
    { type: 'result', subtype: 'success', result: fileContents },
  ];
  const steps = run.flatMap(m => stepsOf(m, places));
  assert.deepEqual(steps.map(s => s.label), ['Reading src/policy.ts in orbit_app', 'Writing notes.md in orbit_app', `Searching orbit_app for "${'x'.repeat(39)}…"`]);
  const all = JSON.stringify(steps);
  for (const leak of ['export const', 'policy.ts\\n', SECRETS.anthropic, SECRETS.jwt, 'I will read it']) assert.ok(!all.includes(leak), leak);
  for (const s of steps) assert.ok(s.label.length <= STEP_MAX);
});

test('secrets in a Grep pattern, a WebFetch URL, a mail subject or the browser never show', () => {
  for (const [kind, secret] of Object.entries(SECRETS)) {
    const shown = [
      label('Grep', { pattern: secret, path: M }),
      label('Grep', { pattern: `token=${secret}` }),
      label('Grep', { pattern: `apiKey: "${secret}"` }),
      label('WebFetch', { url: `https://example.com/cb?code=${secret}` }),
      label('WebFetch', { url: `https://admin:${secret}@example.com/x` }),
      label('mcp__nova__send_mail', { to: 'globex.io/lead.personal', subject: `rotate ${secret} today`, body: secret }),
      label('WebSearch', { query: `is ${secret} leaked` }),
      label('mcp__nova__browser', { action: 'type', text: secret }),
      label('mcp__nova__browser', { action: 'goto', url: `https://example.com/?t=${secret}` }),
    ];
    for (const l of shown) {
      assert.ok(l, kind);
      // neither the secret nor a telling piece of it
      for (const piece of [secret, secret.slice(0, 16), secret.slice(-12)]) assert.ok(!l!.includes(piece), `${kind} leaked into: ${l}`);
    }
  }
  assert.equal(label('WebFetch', { url: 'https://admin:hunter2@internal.example.com:8443/a?x=1#frag' }), 'Reading internal.example.com');
  assert.equal(label('Grep', { pattern: 'STRIPE_KEY=sk_test_abc12345678' }), `Searching for "STRIPE_KEY=${HIDDEN}"`);
  // nothing of a subject shows after its first blank
  assert.equal(label('mcp__nova__send_mail', { to: 'globex.io/lead.personal', subject: `key ${SECRETS.githubPat} is out` }), `Mailing the globex.io lead: "key ${HIDDEN}…"`);
});

test('the redactor blanks values, keeps the words around them, and leaves names and paths alone', () => {
  assert.equal(redact('DATABASE_URL=postgres://u:p@db/x'), `DATABASE_URL=${HIDDEN}`);
  assert.equal(redact('password: "hunter2"'), `password: ${HIDDEN}`);
  assert.equal(redact('Authorization: Bearer abcdef123456'), `Authorization: Bearer ${HIDDEN}`);
  assert.equal(redact('see https://u:p@example.com/a?token=1&b=2'), `see https://${HIDDEN}@example.com/a?${HIDDEN}`);
  assert.equal(redact('-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----'), HIDDEN);
  for (const keep of ['useLiveStepsForNovaTurn2', 'getUserProfileByIdV2Handler', 'SDKActiveGoalMessage', '/Users/sam/Projects/Web3App/src/index.ts', 'src/components/Dashboard2/LiveSteps.tsx', 'the auth: it uses cookies']) assert.equal(redact(keep), keep);
});

test('a value runs to a space or a closing quote, after a name in any case, in markdown, or said in words', () => {
  // the value of a name like a secret's keeps going past "&", ";", "," and ")", and past a quote inside it
  assert.equal(redact('PASSWORD=Tr0ub4dor&3xyz'), `PASSWORD=${HIDDEN}`);
  assert.equal(redact('password=abc"def123 ok'), `password=${HIDDEN} ok`);
  assert.equal(redact('"PASSWORD=abc" ok'), `"PASSWORD=${HIDDEN}" ok`);
  // ...but a "&" before another name=value ends it
  assert.equal(redact('token=abc123&user=me'), `token=${HIDDEN}&user=${HIDDEN}`);
  // an env file's value with spaces round the "=", and "pass" as a word of a name, but not inside one
  assert.equal(redact('FOO = barbaz'), `FOO = ${HIDDEN}`);
  assert.equal(redact('db_pass=letmein smtpPass: hunter2'), `db_pass=${HIDDEN} smtpPass: ${HIDDEN}`);
  for (const keep of ['compass=north', 'test_passed=true', 'bypass: enabled', 'apiKey: string;', 'the auth: it uses cookies']) assert.equal(redact(keep), keep);
  // markdown round the name, and a secret said in words; a plain word after "is" stays
  assert.equal(redact('**Password:** hunter2'), `**Password:** ${HIDDEN}`);
  assert.equal(redact('**The password is** hunter2.'), `**The password is** ${HIDDEN}.`);
  assert.equal(redact('The API key: correcthorse'), `The API key: ${HIDDEN}`);
  assert.equal(redact('The password is still hunter2xyz, then'), `The password is still ${HIDDEN}, then`);
  for (const keep of ['The key is to check the cache.', "The password isn't set yet.", 'The token was refreshed.']) assert.equal(redact(keep), keep);
  // a password before an "@" without a scheme; a mail field before an address is not a user
  assert.equal(redact('ssh admin:s3cret@10.0.0.1'), `ssh admin:${HIDDEN}@10.0.0.1`);
  for (const keep of ['from:alice@example.com', 'git@github.com:org/repo.git']) assert.equal(redact(keep), keep);
  // and before any punctuation is dropped from a name
  assert.equal(label('mcp__nova__list_jobs', { project: 'PASSWORD=hunter2xyz' }), `Listing PASSWORD${HIDDEN}'s jobs`);
});

test('the redactor finds a value set in code, inside escaped JSON quotes, or in curly quotes', () => {
  // each rule on its own: redact() blanks every value it finds and keeps the text after it
  const cases: [string, string][] = [
    ['process.env["DB_PASSWORD"] = "hunter2xyz"', `process.env["DB_PASSWORD"] = ${HIDDEN}`],
    ["os.environ['DB_PASSWORD'] = 'hunter2xyz' for", `os.environ['DB_PASSWORD'] = ${HIDDEN} for`],
    ['user[password]=hunter2xyz to', `user[password]=${HIDDEN} to`],
    ['dbPassword := "hunter2xyz" here', `dbPassword := ${HIDDEN} here`],
    ['const password: string = "hunter2 xyz";', `const password: ${HIDDEN};`],
    ['PASSWORD: str = "hunter2xyz"', `PASSWORD: ${HIDDEN}`],
    ['const PASSWORD: &str = "hunter2xyz";', `const PASSWORD: ${HIDDEN};`],
    ['password: hunter2xyz=', `password: ${HIDDEN}`],
    ['{"body":"{\\"password\\":\\"hunter2 xyz\\"}"}', `{"body":"{\\"password\\":${HIDDEN}}"}`],
    ['{"password":"hun\\"ter2 xyz"} in', `{"password":${HIDDEN}} in`],
    ['password: “correct horse battery staple” for', `password: ${HIDDEN} for`],
    ['DB_PASSWORD=“correct horse battery” in', `DB_PASSWORD=${HIDDEN} in`],
    ['password: ‘correct horse’ x', `password: ${HIDDEN} x`],
    ['The password is “correct horse” ok', `The password is ${HIDDEN} ok`],
  ];
  for (const [text, want] of cases) assert.equal(redact(text), want, text);
  // a type alone, or a name that isn't a secret's, is not a value
  for (const keep of ['apiKey: string;', 'password: string', 'const name: string = "Owner"', 'url := "https://example.com"']) assert.equal(redact(keep), keep);
});

test('what is shown fails closed: a piece of text ends at its first blank, so nothing after it can show', () => {
  // values whose end the rules can misjudge: a space inside, curly quotes, a key wrapped onto the next line
  const leads = [`token ${SECRETS.githubPat}`, 'PASSWORD=hunter2 xyz', 'password: “correct horse” and', 'ghp_A1b2C3d4E5f6G7h8I9j0\nK1l2M3n4O5p6', 'secret: hunter2xyz;'];
  for (const lead of leads) {
    const text = `${lead} TAIL-MARKER more words`;
    const shown: [string, string][] = [
      ['Grep', label('Grep', { pattern: text })!], ['Glob', label('Glob', { pattern: text })!], ['WebSearch', label('WebSearch', { query: text })!],
      ['subject', label('mcp__nova__send_mail', { to: 'nova/lead.personal', subject: text })!], ['helper', label('Agent', { description: text })!],
      ['project', label('mcp__nova__list_jobs', { project: text })!],
      ['tool name', label(`mcp__acme__${text}`)!], ['thought', thoughtLine(text) ?? ''],
    ];
    // a connector Nova doesn't know by name shows none of its words at all
    assert.equal(label('mcp__nova__connector', { service: text, action: 'call', tool: text }), 'Asking a connector');
    for (const [where, s] of shown) {
      assert.doesNotMatch(s, /TAIL|more words|xyz|horse|K1l2/i, `${where} of ${JSON.stringify(lead)}: ${s}`);
      // a thought with nothing before its blank is none at all
      if (where === 'thought' && !s) continue;
      const after = s.slice(s.indexOf(HIDDEN) + HIDDEN.length);
      assert.ok(s.includes(HIDDEN) && /^…(?:"|'s jobs| \(acme\))?$/.test(after), `${where} of ${JSON.stringify(lead)}: ${s}`);
    }
  }
  // a thought ends at its first blank, with "…" after it when anything followed
  assert.equal(thoughtLine('The password is hunter2xyz, then I log in.'), `The password is ${HIDDEN}…`);
  assert.equal(thoughtLine('The key is ghp_A1b2C3d4E5f6G7h8I9j0'), `The key is ${HIDDEN}`);
  assert.equal(thoughtLine('Checking it. The key is ghp_A1b2C3d4E5f6G7h8I9j0 then more.'), 'Checking it.');
  // a path is redacted whole before it is shortened, and ends at its first blank too
  assert.equal(label('Read', { file_path: `${home}/Downloads/${SECRETS.anthropic}-copy-of-backup.txt` }), `Reading ~/Downloads/${HIDDEN}…`);
  assert.equal(label('Read', { file_path: `${M}/fixtures/${SECRETS.githubPat}/notes-TAIL.md` }), `Reading fixtures/${HIDDEN}… in orbit_app`);
  const deep = label('Read', { file_path: `${M}/${'deep/'.repeat(12)}${SECRETS.githubPat}-copy.txt` })!;
  assert.ok(deep.endsWith(`${HIDDEN}… in orbit_app`) && !deep.includes(SECRETS.githubPat.slice(-8)), deep);
});

test('labelling a 10,000-character input of each tricky shape takes under 20 ms', t => {
  // shapes that made the old rules read the same text over and over: repeated names, signs, schemes, quotes and runs
  const units = [
    'a-key-', 'key.', 'my-token-', 'api-key-rotation-session-auth-', 'key:', 'key=', 'key:key=', 'a=a:', 'password: ', 'password is ', 'the key is to ',
    'pass phrase: ', 'db_pass=a;', 'PASSWORD=a&', 'token=a&b=', 'a&b=c,d;e=f)', 'a.', 'a://', 'a://b:', 'https://a.b/', 'eyJ-', 'eyJabcd.', '&a', '?a=b&',
    'a:b@', 'admin:x', '@', ':', '=', '"', '`', "'", 'secret="', '-----BEGIN PRIVATE KEY-----', '-----BEGIN', ' PRIVATE KEY', 'A_', 'Bearer ', 'sk-abcdefg.',
    'aB1+/', '0123456789abcdef', 'a/', '~/', '**', '\\', '.\n', '# ', '```', '\ud83d', '😀', 'x',
    // a type, an index, ":=", escaped and curly quotes between a name and its value
    'pwd: a.b ', 'pwd: x<', 'secret: str ', 'token: a', 'pwd:a=', '["pwd"]', 'pwd]=', 'pwd := ', '\\"', '\\\\', 'pwd=\\"', 'pwd:\\\\\\"', '“pwd”: “', '‘', '•••',
  ];
  const n = 10_000;
  const inputs = units.map(u => [JSON.stringify(u), u.repeat(Math.ceil(n / u.length)).slice(0, n)]);
  inputs.push(['spaces, then a password', `${' '.repeat(n - 19)}password=hunter2xyz`], ['a long word, then a space', `${'x'.repeat(n - 3)} yy`]);
  const calls: [string, (s: string) => string | null][] = [
    ['Grep', s => label('Grep', { pattern: s, path: s })],
    ['WebSearch', s => label('WebSearch', { query: s })],
    ['thought', s => thoughtLine(s)],
    ['mail', s => label('mcp__nova__send_mail', { to: s, subject: s })],
    ['Read', s => label('Read', { file_path: s })],
    ['WebFetch', s => label('WebFetch', { url: s })],
    ['project', s => label('mcp__nova__give_objective', { project: s })],
    ['service', s => label('mcp__nova__connector', { service: s, action: 'tools', tool: s })],
    ['tool name', s => label(`mcp__${s}__${s}`, {})],
  ];
  let slowest = { ms: 0, what: '' };
  for (const [shape, s] of inputs) {
    assert.equal(s.length, n);
    for (const [what, f] of calls) {
      // the best of three: the labeller's own time, not a garbage collection that lands during it
      let ms = Infinity, out: string | null = null;
      for (let i = 0; i < 3; i++) { const t0 = performance.now(); out = f(s); ms = Math.min(ms, performance.now() - t0); }
      if (ms > slowest.ms) slowest = { ms, what: `${what} of ${shape}` };
      if (out !== null) assert.ok(out.isWellFormed() && [...out].length <= THOUGHT_MAX, `${what} of ${shape}: ${out}`);
    }
  }
  t.diagnostic(`slowest: ${slowest.what}, ${slowest.ms.toFixed(2)} ms`);
  assert.ok(slowest.ms < 20, `${slowest.what} took ${slowest.ms.toFixed(1)} ms`);
});

test("a thought is the first sentence of the model's summary, short and redacted", () => {
  assert.equal(thoughtLine('**Planning the search**\n\nI need to look at the policy file. Then the tests.'), 'Planning the search');
  assert.equal(thoughtLine('I need to look at src/policy.ts first. Then the tests.'), 'I need to look at src/policy.ts first.');
  // a thought ends at its first blank
  assert.equal(thoughtLine(`The token ${SECRETS.jwt} looks expired. More.`), `The token ${HIDDEN}…`);
  assert.equal(thoughtLine(`Using AWS key ${SECRETS.aws} with secret ${SECRETS.awsSecret} here.`), `Using AWS key ${HIDDEN}…`);
  const long = thoughtLine(`${'word '.repeat(100)}end.`)!;
  assert.ok(long.length <= THOUGHT_MAX && long.endsWith('…'));
  for (const empty of ['', '   \n  ', SECRETS.anthropic, `**${SECRETS.githubPat}**`, '```\ncode\n```', undefined, null, 42]) assert.equal(thoughtLine(empty), null, String(empty));
});

test("a run's steps: tool calls and thinking summaries, once each, never a helper's or redacted thinking", () => {
  const msg = (content: unknown[], extra = {}) => ({ type: 'assistant', message: { content }, ...extra });
  const seen = new Set<string>();
  const steps = [
    msg([{ type: 'thinking', thinking: 'Checking what job 3 is doing. It may be stuck.', signature: 's' }]),
    msg([{ type: 'redacted_thinking', data: 'opaque' }]),
    msg([{ type: 'thinking', thinking: '', signature: 's' }]),
    msg([{ type: 'tool_use', id: 'x', name: 'mcp__nova__job_status', input: { job_id: 3 } }]),
    msg([{ type: 'tool_use', id: 'x', name: 'mcp__nova__job_status', input: { job_id: 3 } }]),
    msg([{ type: 'tool_use', id: 'y', name: 'Read', input: { file_path: `${M}/a.ts` } }], { parent_tool_use_id: 'helper' }),
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: 'Job 3 is stuck on review' }] } },
  ].flatMap(m => stepsOf(m, places, seen));
  assert.deepEqual(steps.map(s => [s.kind, s.label]), [['thought', 'Checking what job 3 is doing.'], ['step', 'Checking job 3']]);
  for (const s of steps) assert.ok(typeof s.at === 'number' && s.at > 0);
});

test('a step is handed over without waiting, and a throw or a rejection inside onStep is ignored', async () => {
  const unhandled: unknown[] = [];
  const note = (e: unknown) => unhandled.push(e);
  process.on('unhandledRejection', note);
  const m = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'mcp__nova__read_mail', input: {} }, { type: 'tool_use', id: 'b', name: 'mcp__nova__approvals', input: {} }] } };
  const got: Step[] = [];
  assert.doesNotThrow(() => reportSteps(m, s => { got.push(s); throw new Error('boom'); }, places));
  assert.equal(got.length, 2, 'a throw on the first step still lets the second through');
  let settled = false;
  reportSteps(m, async () => { await new Promise(r => setTimeout(r, 20)); settled = true; throw new Error('late'); }, places);
  assert.equal(settled, false, 'never awaited');
  await new Promise(r => setTimeout(r, 60));
  process.off('unhandledRejection', note);
  assert.deepEqual(unhandled, []);
});

test('steps read back from a chat row, and anything unreadable is none', () => {
  const s: Step[] = [{ at: 1, kind: 'step', label: 'Checking job 3' }, { at: 2, kind: 'thought', label: 'Hmm.' }];
  assert.deepEqual(parseSteps(JSON.stringify(s)), s);
  assert.equal(parseSteps(null), null);
  assert.equal(parseSteps('{not json'), null);
  assert.deepEqual(parseSteps(JSON.stringify([{ kind: 'step', label: 'ok', at: 3 }, { kind: 'other', label: 'x' }, 5])), [{ at: 3, kind: 'step', label: 'ok' }]);
});
