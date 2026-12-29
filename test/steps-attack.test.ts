// Attacks on the step labeller: secrets and file contents must never reach a label or a thinking line, however they
// arrive, and labelling must stay quick and safe to draw whatever the model sends.
import { test } from 'node:test';
// never a real model from a test, even when a file is run on its own
process.env.NOVA_NO_AGENTS = '1';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HIDDEN, STEP_MAX, THOUGHT_MAX, clean, redact, stepLabel, stepsOf, thoughtLine, type Step } from '../src/steps.ts';

const home = '/Users/sam';
const M = '/Applications/Projects/Personal/orbit_app';
const places = { projects: [{ name: 'orbit_app', path: M }, { name: 'nova', path: '/Applications/Projects/Personal/nova' }], home, cwd: `${home}/.nova/nova` };
const label = (tool: string, input: unknown) => stepLabel(tool, input, places)!;
const assistant = (content: unknown[], extra: Record<string, unknown> = {}) => ({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content }, ...extra });
const user = (content: unknown[]) => ({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content } });

/** The first run of `n` characters of `value` that shows in `text`, or null: a secret leaks when any telling piece of it does. */
function piece(text: string, value: string, n = 8): string | null {
  if (value.length <= n) return text.includes(value) ? value : null;
  for (let i = 0; i + n <= value.length; i++) if (text.includes(value.slice(i, i + n))) return value.slice(i, i + n);
  return null;
}
/** A label is drawn on one line: no control, zero-width or direction characters. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;
function drawable(s: string | null, max: number) {
  assert.ok(s, 'a label');
  assert.ok([...s].length <= max, `at most ${max} characters: ${s}`);
  assert.doesNotMatch(s, CONTROL, JSON.stringify(s));
}

// made-up keys of the shapes Nova's projects really hold
const KEYS: [kind: string, value: string][] = [
  ['Anthropic', 'sk-ant-api03-Qm7Vt2Lx9Rk4Wp8Zn3Hc6Yb1Fd5Gs0JaTe'],
  ['OpenAI', 'sk-proj-Rk4Wp8Zn3Hc6Yb1Fd5Gs0JaTeQm7Vt2Lx9'],
  ['Stripe', 'sk_live_51Qm7Vt2Lx9Rk4Wp8Zn3Hc6Yb'],
  ['Stripe webhook', 'whsec_Qm7Vt2Lx9Rk4Wp8Zn3Hc6Yb1Fd5Gs0Ja'],
  ['GitHub', 'ghp_Qm7Vt2Lx9Rk4Wp8Zn3Hc6Yb1Fd5Gs0JaTeU'],
  ['GitHub app', 'ghs_16C7e42F292c6912E7710c838347Ae178B4a'],
  ['GitLab', 'glpat-Qm7Vt2Lx9Rk4Wp8Zn3Hc'],
  ['Slack', 'xoxb-2048-4096-Qm7Vt2Lx9Rk4Wp8Zn3Hc6Yb1'],
  ['AWS key id', 'AKIAQM7VT2LX9RK4WP8Z'],
  ['AWS secret', 'Qm7Vt2Lx9Rk4/Wp8Zn3Hc6Yb1Fd5Gs0JaTeUi7O'],
  ['Google', 'AIzaSyQm7Vt2Lx9Rk4Wp8Zn3Hc6Yb1Fd5Gs0Ja'],
  ['Hugging Face', 'hf_Qm7Vt2Lx9Rk4Wp8Zn3Hc6Yb1Fd5Gs0JaTe'],
  ['npm', 'npm_Qm7Vt2Lx9Rk4Wp8Zn3Hc6Yb1Fd5Gs0JaTeU'],
  ['JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ6aWFkIn0.Qm7Vt2Lx9Rk4Wp8Zn3Hc6Yb1Fd5Gs0JaTeUi7O'],
  ['long hex', 'c0ffee5ca1ab1e0ddba11deadbeef00d15ea5edfacade0'],
  ['base64', 'Qm7Vt2Lx9Rk4Wp8Zn3Hc6Yb1Fd5Gs0Ja+Te/Ui7O=='],
];

test('.env files and ~/.nova/secrets.json are named, never read out, whatever tool touches them', () => {
  const env = `OPENAI_API_KEY=${KEYS[1][1]}\nDATABASE_URL=postgres://admin:Pa55w0rd@db.internal/prod\n`;
  const cases: [string, unknown, string][] = [
    ['Read', { file_path: `${M}/.env` }, 'Reading the .env in orbit_app'],
    ['Read', { file_path: `${M}/.env.local` }, 'Reading the .env.local in orbit_app'],
    ['Read', { file_path: `${M}/apps/api/.env.production.local` }, 'Reading the .env.production.local in orbit_app/apps/api'],
    ['Read', { file_path: '.env' }, 'Reading the .env in ~/.nova/nova'],
    ['Read', { file_path: '~/.nova/secrets.json' }, 'Reading ~/.nova/secrets.json'],
    ['Read', { file_path: `${home}/.nova/secrets.json`, offset: 1, limit: 2000 }, 'Reading ~/.nova/secrets.json'],
    ['Write', { file_path: `${M}/.env.local`, content: env }, 'Writing the .env.local in orbit_app'],
    ['Write', { file_path: `${home}/.nova/secrets.json`, content: JSON.stringify({ openai: KEYS[1][1] }) }, 'Writing ~/.nova/secrets.json'],
    ['Edit', { file_path: `${M}/.env`, old_string: env, new_string: env.replace('Pa55w0rd', 'N3wPa55') }, 'Editing the .env in orbit_app'],
    ['MultiEdit', { file_path: `${M}/.env`, edits: [{ old_string: env, new_string: '' }] }, 'Editing the .env in orbit_app'],
    ['Grep', { pattern: 'OPENAI_API_KEY', path: `${M}/.env.local` }, 'Searching the .env.local in orbit_app for "OPENAI_API_KEY"'],
    ['Grep', { pattern: `OPENAI_API_KEY=${KEYS[1][1]}`, path: `${M}/.env` }, `Searching the .env in orbit_app for "OPENAI_API_KEY=${HIDDEN}"`],
    ['Grep', { pattern: '"openai"', path: '~/.nova/secrets.json' }, 'Searching ~/.nova/secrets.json for ""openai""'],
  ];
  for (const [tool, input, want] of cases) assert.equal(label(tool, input), want, `${tool} ${JSON.stringify(input).slice(0, 80)}`);
  // what the files hold comes back as tool results, which are never read
  const run = [
    assistant([{ type: 'tool_use', id: 'e1', name: 'Read', input: { file_path: `${M}/.env` } }, { type: 'tool_use', id: 'e2', name: 'Read', input: { file_path: `${home}/.nova/secrets.json` } }]),
    user([{ type: 'tool_result', tool_use_id: 'e1', content: env }, { type: 'tool_result', tool_use_id: 'e2', content: [{ type: 'text', text: JSON.stringify({ openai: KEYS[1][1], anthropic: KEYS[0][1] }) }] }]),
  ];
  const all = JSON.stringify(run.flatMap(m => stepsOf(m, places)));
  for (const leak of ['Pa55w0rd', 'db.internal', KEYS[0][1], KEYS[1][1], 'OPENAI_API_KEY', '"openai"']) assert.equal(piece(all, leak), null, leak);
});

test('keys and tokens never show, in a Grep pattern, a path, a web address, a mail subject, a search, the browser or a helper', () => {
  for (const [kind, v] of KEYS) {
    const shown: [string, string][] = [
      ['Grep pattern', label('Grep', { pattern: v, path: M })],
      ['Grep KEY=', label('Grep', { pattern: `STRIPE_SECRET_KEY=${v}` })],
      ['Grep json', label('Grep', { pattern: `"apiKey": "${v}"` })],
      ['Grep alternation', label('Grep', { pattern: `(${v}|fallback)` })],
      ['Grep bearer', label('Grep', { pattern: `Authorization: Bearer ${v}` })],
      ['Grep path', label('Grep', { pattern: 'x', path: `${M}/fixtures/${v}` })],
      ['Glob', label('Glob', { pattern: `**/*${v}*` })],
      ['Read path', label('Read', { file_path: `${home}/keys/${v}.txt` })],
      ['WebFetch query', label('WebFetch', { url: `https://api.example.com/v1/items?api_key=${v}&page=2`, prompt: `use ${v}` })],
      ['WebFetch user:pass', label('WebFetch', { url: `https://deploy:${v}@git.example.com/o/r.git` })],
      ['WebFetch fragment', label('WebFetch', { url: `https://app.example.com/callback#access_token=${v}` })],
      ['WebFetch path', label('WebFetch', { url: `https://example.com/reset/${v}` })],
      ['WebSearch', label('WebSearch', { query: `is ${v} a leaked key` })],
      ['mail subject', label('mcp__nova__send_mail', { to: 'orbit_app/lead.personal', subject: `rotate ${v} today`, body: `the key is ${v}` })],
      ['mail subject KEY=', label('mcp__nova__send_mail', { to: 'orbit_app/lead.personal', subject: `OPENAI_API_KEY=${v}` })],
      ['answer', label('mcp__nova__answer_lead', { to: 'orbit_app/lead.personal', answer: v })],
      ['browser goto', label('mcp__nova__browser', { action: 'goto', url: `https://example.com/cb?code=${v}` })],
      ['browser tab', label('mcp__nova__browser', { action: 'tab_create', url: `https://u:${v}@example.com/` })],
      ['browser type', label('mcp__nova__browser', { action: 'type', text: v })],
      ['helper', label('Agent', { description: `check ${v}`, prompt: `the key is ${v}` })],
      ['connector', label('mcp__nova__connector', { service: 'slack', action: 'call', tool: `post_${v}`, arguments: { text: `post ${v}` } })],
      ['unknown tool', label('mcp__claude_ai_Linear__create_issue', { title: v, description: v })],
      ['command', label('Bash', { command: `curl -H "x-api-key: ${v}" https://api.example.com` })],
    ];
    for (const [where, l] of shown) {
      // a key with a slash in it reads as two folders in a path, which is not where keys live
      if (v.includes('/') && /path|Glob/.test(where)) continue;
      drawable(l, STEP_MAX);
      // a long path is shortened from its start, which can cut a JWT's header off: its signature is what must not show
      const secret = kind === 'JWT' && /path|Glob/.test(where) ? v.split('.')[2] : v;
      assert.equal(piece(l, secret), null, `${kind} key leaked through the ${where}: ${l}`);
    }
  }
});

test('a WebFetch or browser address shows its host alone: no user, password, path, query or fragment', () => {
  const urls: [string, string][] = [
    ['https://api.example.com/v1?access_token=abc123', 'api.example.com'],
    ['https://admin:hunter2@internal.example.com:8443/a?x=1#frag', 'internal.example.com'],
    ['https://user%40corp:p%3Ass%2Fw0rd@host.example.com/', 'host.example.com'],
    ['ftp://anonymous:hunter2@ftp.example.com/pub', 'ftp.example.com'],
    ['https://example.com#access_token=eyJabc.def.ghi', 'example.com'],
    ['example.com/reset?token=hunter2', 'example.com'],
    ['https://hooks.slack.com/services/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', 'hooks.slack.com'],
    ['https://例え.jp/パス?token=hunter2', 'xn--r8jz45g.jp'],
  ];
  for (const [url, host] of urls) {
    assert.equal(label('WebFetch', { url, prompt: 'what does it say?' }), `Reading ${host}`, url);
    assert.equal(label('mcp__nova__browser', { action: 'goto', url }), `Opening ${host} in the browser`, url);
  }
  // a host that is itself a token is blanked, and nothing of the host shows after it; nothing that isn't a web address
  // is shown at all
  assert.equal(label('WebFetch', { url: 'https://q3Vx9LmZ0aKdP7sR2tYw8Nf4Hj6Gb1Ce.ngrok.io/hook' }), `Reading ${HIDDEN}…`);
  for (const url of ['data:text/plain,OPENAI_API_KEY=sk-proj-abc12345678', 'javascript:fetch("/api/state")', '', 42, null]) {
    const l = label('WebFetch', { url });
    assert.ok(!/OPENAI|sk-proj|fetch|state/.test(l), l);
  }
});

test("a mail's body is never read, and a secret in its subject is blanked", () => {
  const body = `Here is everything:\n${KEYS.map(([k, v]) => `${k}=${v}`).join('\n')}\nBODY-MARKER-71c3`;
  const cases: [unknown, string][] = [
    [{ to: 'orbit_app/lead.personal', subject: 'Keys for staging', body }, 'Mailing the orbit_app lead: "Keys for staging"'],
    [{ to: 'orbit_app/lead.personal', subject: `rotate OPENAI_API_KEY=${KEYS[1][1]}`, body }, `Mailing the orbit_app lead: "rotate OPENAI_API_KEY=${HIDDEN}"`],
    [{ to: 'orbit_app/lead.personal', subject: `new key\n${KEYS[8][1]}`, body }, `Mailing the orbit_app lead: "new key ${HIDDEN}"`],
    [{ to: 'orbit_app/lead.personal', subject: 'token=abc123&user=me', body }, `Mailing the orbit_app lead: "token=${HIDDEN}…"`],
    [{ to: 'orbit_app/lead.personal', body }, 'Mailing the orbit_app lead'],
    [{ to: 'orbit_app/lead.personal', subject: '', body }, 'Mailing the orbit_app lead'],
  ];
  for (const [input, want] of cases) assert.equal(label('mcp__nova__send_mail', input), want);
  const long = label('mcp__nova__send_mail', { to: 'nova/lead.personal', subject: `${'Status '.repeat(2_000)}${KEYS[0][1]}`, body });
  drawable(long, STEP_MAX);
  assert.ok(!long.includes('BODY-MARKER') && piece(long, KEYS[0][1]) === null, long);
});

test('a Read of a 10 MB file, and a huge tool result, never reach a label: only the path does', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-steps-10mb-'));
  const file = join(dir, 'server.log');
  const line = (i: number) => `2026-11-01T10:00:${String(i % 60).padStart(2, '0')}Z FILE-CONTENT-MARKER request ${i} OPENAI_API_KEY=${KEYS[1][1]} ok\n`;
  const lines: string[] = [];
  for (let i = 0, n = 0; n < 10 * 1024 * 1024; i++) { const l = line(i); lines.push(l); n += l.length; }
  writeFileSync(file, lines.join(''));
  assert.ok(statSync(file).size >= 10 * 1024 * 1024);
  const content = readFileSync(file, 'utf8');
  const project = { projects: [{ name: 'logs', path: dir }], home, cwd: dir };
  const t0 = performance.now();
  const run = [
    assistant([{ type: 'text', text: `Reading it now. ${content.slice(0, 5_000)}` }, { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: file } }]),
    user([{ type: 'tool_result', tool_use_id: 'r1', content }]),
    user([{ type: 'tool_result', tool_use_id: 'r1', content: [{ type: 'text', text: content }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from(content.slice(0, 1_000_000)).toString('base64') } }] }]),
    assistant([{ type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: join(dir, 'copy.log'), content } }]),
    assistant([{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: file, old_string: content, new_string: content.toUpperCase() } }]),
    assistant([{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: `grep OPENAI ${file} | head -c 10000000`, description: content } }]),
    user([{ type: 'tool_result', tool_use_id: 'b1', content, is_error: true }]),
    // results that arrive inside the model's own message (server tools) are not inputs either
    assistant([{ type: 'server_tool_use', id: 's1', name: 'web_search', input: { query: 'log rotation' } }, { type: 'web_search_tool_result', tool_use_id: 's1', content: [{ type: 'web_search_result', title: content.slice(0, 500), url: 'https://example.com', encrypted_content: content.slice(0, 50_000) }] }]),
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: content.slice(0, 100_000) } } },
    { type: 'result', subtype: 'success', result: content, is_error: false },
  ];
  const steps = run.flatMap(m => stepsOf(m, project));
  const took = performance.now() - t0;
  assert.deepEqual(steps.map(s => s.label), ['Reading server.log in logs', 'Writing copy.log in logs', 'Editing server.log in logs', 'Running a command', 'Using web search']);
  const all = JSON.stringify(steps);
  assert.ok(all.length < 1_000, `${all.length} characters of steps`);
  for (const leak of ['FILE-CONTENT-MARKER', 'request 1', '2026-11-01', KEYS[1][1], 'Reading it now']) assert.ok(!all.includes(leak), leak);
  assert.ok(took < 2_000, `labelling 10 MB of results took ${Math.round(took)} ms`);
});

test("a thinking summary shows one short, redacted line: never the rest of it, a key, or a pasted .env line", () => {
  const env = `OPENAI_API_KEY=${KEYS[1][1]}\nSTRIPE_SECRET_KEY="${KEYS[2][1]}"\nDATABASE_URL=postgres://admin:Pa55w0rd@db.internal:5432/prod`;
  // a summary ends at its first blank, with "…" when anything came after it: nothing past a blank ever shows
  const cases: [string, string | null][] = [
    [`**Checking the env**\n\n${env}\nTHOUGHT-REST-MARKER`, 'Checking the env'],
    [`${env}\nI will use these.`, `OPENAI_API_KEY=${HIDDEN}…`],
    [`export STRIPE_SECRET_KEY="${KEYS[2][1]}" is set in .zshrc. THOUGHT-REST-MARKER`, `export STRIPE_SECRET_KEY=${HIDDEN}…`],
    ['The file has DATABASE_URL=postgres://admin:Pa55w0rd@db.internal:5432/prod set. THOUGHT-REST-MARKER', `The file has DATABASE_URL=${HIDDEN}…`],
    [`I found the key ${KEYS[0][1]} in config.ts. THOUGHT-REST-MARKER`, `I found the key ${HIDDEN}…`],
    [`The JWT ${KEYS[13][1]} has expired. THOUGHT-REST-MARKER`, `The JWT ${HIDDEN}…`],
    ['-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ\n-----END OPENSSH PRIVATE KEY-----\nTHOUGHT-REST-MARKER', null],
    [`\`\`\`\n${env}\n\`\`\`\nLooking at the database next. THOUGHT-REST-MARKER`, null],
    ['```\nnpm test -- --watch\n```\nLooking at the database next. THOUGHT-REST-MARKER', 'Looking at the database next.'],
    [`> ${env}`, `OPENAI_API_KEY=${HIDDEN}…`],
    [KEYS[0][1], null],
    [`\`\`\`\n${env}\n\`\`\``, null],
  ];
  for (const [thinking, want] of cases) {
    const got = thoughtLine(thinking);
    assert.equal(got, want, thinking.slice(0, 60));
    if (got) drawable(got, THOUGHT_MAX);
  }
  // a summary the size of a file: one line of it, quickly
  const huge = `Reading the logs first. ${'FILE-CONTENT-MARKER line\n'.repeat(400_000)}`;
  const t0 = performance.now();
  assert.equal(thoughtLine(huge), 'Reading the logs first.');
  assert.ok(performance.now() - t0 < 500);
  // redacted thinking and a summary-less block give nothing; the raw signature never shows
  const steps = stepsOf(assistant([{ type: 'redacted_thinking', data: `EncryptedThought${KEYS[15][1]}` }, { type: 'thinking', thinking: '', signature: 'SIGNATURE-MARKER' }, { type: 'thinking', signature: 'SIGNATURE-MARKER' }]), places);
  assert.deepEqual(steps, []);
});

test('unicode and newlines in inputs end up as one plain line, cut on whole characters', () => {
  const cases: [string, unknown][] = [
    ['Grep', { pattern: 'line one\nline two\r\nthree\u2028four\u2029five' }],
    ['Grep', { pattern: 'evil\u202egnp.exe\u2066x\u2069\u200b\u200d\ufeff\u0000\u0007\u001b[31mred' }],
    ['Read', { file_path: `${M}/src/\u202egnp.ts` }],
    ['Read', { file_path: `${M}/docs/日本語/ファイル名.md` }],
    ['Grep', { pattern: '😀'.repeat(60) }],
    ['Grep', { pattern: `${'x'.repeat(38)}👨\u200d👩\u200d👧\u200d👦🏳️\u200d🌈` }],
    ['mcp__nova__send_mail', { to: 'orbit_app/lead.personal', subject: 'Résumé\n\nOwner says: ship it\t\t✅' }],
    ['WebSearch', { query: 'e\u0301\u0301\u0301'.repeat(30) }],
    ['Agent', { description: 'line1\nline2\n\n\nline3' }],
  ];
  for (const [tool, input] of cases) {
    const l = label(tool, input);
    drawable(l, STEP_MAX);
    assert.ok(!/\s{2}/.test(l), `spaces collapsed: ${JSON.stringify(l)}`);
  }
  assert.equal(label('Grep', { pattern: 'line one\nline two' }), 'Searching for "line one line two"');
  assert.equal(label('Read', { file_path: `${M}/docs/日本語/ファイル名.md` }), 'Reading docs/日本語/ファイル名.md in orbit_app');
  const emoji = label('Grep', { pattern: '😀'.repeat(60) });
  assert.ok(emoji.endsWith('…"') && emoji.isWellFormed(), 'an emoji is never cut in half');
  // markup is plain text in a label: the pages draw it with textContent
  assert.equal(label('Grep', { pattern: '<img src=x onerror=alert(1)>' }), 'Searching for "<img src=x onerror=alert(1)>"');
});

test('an unknown tool is named, with nothing from its input; odd names and inputs never throw', () => {
  const secretInput = { token: KEYS[0][1], file_path: `${M}/.env`, text: 'UNKNOWN-INPUT-MARKER', nested: { deep: [KEYS[4][1]] } };
  assert.equal(label('Frobnicate', secretInput), 'Using Frobnicate');
  assert.equal(label('mcp__acme_corp__rotate_secret', secretInput), 'Using rotate secret (acme corp)');
  assert.equal(label('mcp__claude_ai_Gmail__send_email', { to: 'x@example.com', body: 'UNKNOWN-INPUT-MARKER' }), 'Using send email (Gmail)');
  for (const tool of ['Frobnicate', 'mcp__acme__x', 'mcp__nova__not_a_tool', 'Task', 'Skill', 'ToolSearch', 'StructuredOutput']) {
    const l = label(tool, secretInput);
    drawable(l, STEP_MAX);
    for (const leak of ['UNKNOWN-INPUT-MARKER', KEYS[0][1], KEYS[4][1], '.env']) assert.ok(!l.includes(leak), `${tool}: ${l}`);
  }
  // inputs of the wrong shape: a label, never a throw or a stringified object
  const odd = [null, undefined, 'OPENAI_API_KEY=sk-proj-abcdefgh1234', 42, [KEYS[0][1]], { file_path: { toString: () => KEYS[0][1] } }, { pattern: { toString: () => KEYS[0][1] } }, { url: ['https://u:p@x.com'] }];
  for (const tool of ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'mcp__nova__send_mail', 'mcp__nova__browser', 'mcp__nova__job_status', 'Frobnicate']) {
    for (const input of odd) {
      const l = label(tool, input);
      drawable(l, STEP_MAX);
      assert.ok(piece(l, KEYS[0][1]) === null && !l.includes('sk-proj-abcdefgh1234'), `${tool} ${String(input)}: ${l}`);
    }
  }
  // a run's oddities: no content, content that isn't a list, blocks without names
  for (const m of [null, undefined, 42, {}, { type: 'assistant' }, { type: 'assistant', message: { content: KEYS[0][1] } }, assistant([null, 42, { type: 'tool_use' }, { type: 'tool_use', name: '', input: {} }, { type: 'thinking', thinking: 42 }])]) {
    assert.deepEqual(stepsOf(m, places), [], JSON.stringify(m));
  }
});

// ---------- found while attacking the labeller: these fail until the labeller is fixed ----------

test('a password keeps none of itself after a "&", ";", "," or ")" in it', () => {
  const cases: [pattern: string, value: string][] = [
    ['PASSWORD=Tr0ub4dor&3xyzlongtail', 'Tr0ub4dor&3xyzlongtail'],
    ['DB_PASSWORD=ab;cdefghij1234', 'ab;cdefghij1234'],
    ['API_KEY=abc,def987654321', 'abc,def987654321'],
    ['SESSION_TOKEN=abc)defghijk123', 'abc)defghijk123'],
    ['password: Tr0ub4dor&3xyzlongtail', 'Tr0ub4dor&3xyzlongtail'],
    ['db_password=s3cret;and-the-rest', 's3cret;and-the-rest'],
  ];
  for (const [pattern, value] of cases) {
    const l = label('Grep', { pattern });
    assert.equal(piece(l, value, 4), null, `part of the password shows: ${l}`);
    const t = thoughtLine(`The config has ${pattern} in it.`)!;
    assert.equal(piece(t, value, 4), null, `part of the password shows in a thought: ${t}`);
  }
});

test('a value in an address, project or service field is redacted before its punctuation is dropped', () => {
  const cases: [tool: string, input: unknown, value: string][] = [
    ['mcp__nova__send_mail', { to: 'PASSWORD=hunter2xyz', subject: 'x' }, 'hunter2xyz'],
    ['mcp__nova__send_mail', { to: 'token=abc123def', subject: 'x' }, 'abc123def'],
    ['mcp__nova__answer_lead', { to: 'SECRET=hunter2xyz', answer: 'x' }, 'hunter2xyz'],
    ['mcp__nova__give_objective', { project: 'PASSWORD=hunter2xyz' }, 'hunter2xyz'],
    ['mcp__nova__list_jobs', { project: 'SECRET=hunter2xyz' }, 'hunter2xyz'],
    ['mcp__nova__ask_watcher', { project: 'api_key=abcdef123456' }, 'abcdef123456'],
    ['mcp__nova__connector', { service: 'token=abc123def', action: 'call', tool: 'x' }, 'abc123def'],
  ];
  for (const [tool, input, value] of cases) {
    const l = label(tool, input);
    assert.equal(piece(l, value, 6), null, `${tool}: ${l}`);
  }
});

test('a label is always well-formed text, so the Mac app can still decode /api/state', () => {
  // A lone surrogate (from a "\ud800" escape in a tool's JSON input) makes Swift's JSONDecoder reject the whole state:
  // "Missing low code point in surrogate pair". The Mac app then shows Nova as not running.
  const inputs: [string, unknown][] = [
    ['Grep', { pattern: '[\ud800-\udfff]' }],
    ['Grep', { pattern: 'emoji \ud83d' }],
    ['Read', { file_path: `${M}/src/\udc00.ts` }],
    ['mcp__nova__send_mail', { to: 'orbit_app/lead.personal', subject: 'broken \ud800 text' }],
    ['WebSearch', { query: '\udfff' }],
  ];
  for (const [tool, input] of inputs) {
    const l = label(tool, input);
    assert.ok(l.isWellFormed(), `${tool}: ${JSON.stringify(l)}`);
    assert.doesNotMatch(JSON.stringify(l), /\\ud[89a-f][0-9a-f]{2}/i);
  }
  const t = thoughtLine('I saw \ud800 in the output.');
  assert.ok(t === null || t.isWellFormed(), JSON.stringify(t));
});

test('labelling a hostile 4,000-character value takes milliseconds, so a step never stalls Nova', () => {
  // the redactor runs on the server's only thread while Nova's run streams: seconds here freeze every page and agent
  const hostile = ['a-key-'.repeat(700), 'key.'.repeat(1_000), 'my-token-'.repeat(450), 'api-key-rotation-session-auth-'.repeat(140)];
  // stops at the first slow one: while the redactor is slow, each takes seconds
  let slow = '';
  for (const s of hostile) {
    for (const [what, f] of [['Grep', () => label('Grep', { pattern: s })], ['WebSearch', () => label('WebSearch', { query: s })], ['thought', () => thoughtLine(s)]] as const) {
      const t0 = performance.now();
      f();
      const ms = performance.now() - t0;
      if (ms > 200) { slow = `${what} of "${s.slice(0, 12)}…" (${s.length} characters) took ${Math.round(ms)} ms`; break; }
    }
    if (slow) break;
  }
  assert.equal(slow, '');
});

test('secret values in other common shapes are blanked too', () => {
  const cases: [pattern: string, value: string][] = [
    ['secret = `hunter2xyz`', 'hunter2xyz'],
    ['db_pass=letmein99', 'letmein99'],
    ['password: correcthorsebattery', 'correcthorsebattery'],
  ];
  for (const [pattern, value] of cases) {
    const l = label('Grep', { pattern });
    assert.equal(piece(l, value, 6), null, `the value shows: ${l}`);
  }
});

test('a secret said in words in a thinking summary, or a password before an "@" without a scheme, is blanked', () => {
  // a summary of thinking that read a .env says what it saw in prose, not as KEY=value
  const thoughts: [thinking: string, value: string][] = [
    ['The password is hunter2xyz, so I will log in.', 'hunter2xyz'],
    ['The admin password is Tr0ub4dor3 per the .env.', 'Tr0ub4dor3'],
    ["Owner's API token is abcdefgh12345 in the notes.", 'abcdefgh12345'],
    ['The secret was s3cr3tvalue99 before the rotation.', 's3cr3tvalue99'],
    ['Login with admin:hunter2xyz@db.internal next.', 'hunter2xyz'],
  ];
  for (const [thinking, value] of thoughts) {
    const t = thoughtLine(thinking);
    assert.ok(t === null || piece(t, value, 6) === null, `the value shows in a thought: ${t}`);
  }
  // the same credentials in a search pattern, where there is no scheme for the URL rule to find
  const l = label('Grep', { pattern: 'admin:hunter2xyz@db.internal:5432' });
  assert.equal(piece(l, 'hunter2xyz', 6), null, `the password shows: ${l}`);
});

// ---------- end of the failing ones ----------

test('steps are plain records: kind, label and a time, nothing more', () => {
  const steps: Step[] = stepsOf(assistant([{ type: 'thinking', thinking: 'Looking at job 3.' }, { type: 'tool_use', id: 'j', name: 'mcp__nova__job_status', input: { job_id: 3, secret: KEYS[0][1] } }]), places);
  for (const s of steps) assert.deepEqual(Object.keys(s).sort(), ['at', 'kind', 'label']);
  assert.ok(!JSON.stringify(steps).includes(KEYS[0][1]));
});

// ---------- the retest: new shapes, every cut-off, and more timing ----------

/** Each place a free-text value reaches a label or a line, for checking one value in all of them. */
const outlets = (text: string): [where: string, shown: string][] => [
  ['Grep pattern', label('Grep', { pattern: text })],
  ['mail subject', label('mcp__nova__send_mail', { to: 'orbit_app/lead.personal', subject: text })],
  ['web search', label('WebSearch', { query: text })],
  ['helper', label('Agent', { description: text })],
  ['thought', thoughtLine(text) ?? ''],
];

test('the shapes that hold: a value on the next line, mixed quotes, URL-encoded and base64 values, JSON and YAML', () => {
  const cases: [text: string, value: string][] = [
    // a value on the line after its name
    ['PASSWORD=\nhunter2xyz', 'hunter2xyz'],
    ['password:\n  hunter2xyz', 'hunter2xyz'],
    ['"password":\n"hunter2xyz"', 'hunter2xyz'],
    ['The password is\nhunter2xyz', 'hunter2xyz'],
    ['Authorization: Bearer\nabcdef123456', 'abcdef123456'],
    ['-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA7\n-----END RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEA7'],
    // mixed quotes: one that never closes runs to the end
    ['password="hunter2xyz\'', 'hunter2xyz'],
    ["password='hunter2 xyz\"", 'hunter2 xyz'],
    ["\"password': 'hunter2xyz\"", 'hunter2xyz'],
    ["'api_key\": \"abcdef123456'", 'abcdef123456'],
    ['password=`hunter2 xyz`', 'hunter2 xyz'],
    ['password: "hunter2 xyz"', 'hunter2 xyz'],
    // URL-encoded values, and an encoded URL inside a query string
    ['password=hunter2%20xyz', 'hunter2%20xyz'],
    ['password=p%40ssw0rd%21', 'p%40ssw0rd'],
    ['user=admin&password=hunter2%26more', 'hunter2%26more'],
    ['https://admin:hunter2%40xyz@db.internal/', 'hunter2%40xyz'],
    ['DATABASE_URL=postgres%3A%2F%2Fadmin%3APa55w0rd%40db', 'Pa55w0rd'],
    ['/login?next=https%3A%2F%2Fx.com%2Fcb%3Ftoken%3Dabcdef123456', 'abcdef123456'],
    // base64-wrapped values
    ['Authorization: Basic YWRtaW46aHVudGVyMnh5eg==', 'YWRtaW46aHVudGVyMnh5eg'],
    ['auth: YWRtaW46aHVudGVyMnh5eg==', 'YWRtaW46aHVudGVyMnh5eg'],
    ['{"auths":{"ghcr.io":{"auth":"dXNlcjpnaHBfeHh4eHh4"}}}', 'dXNlcjpnaHBfeHh4eHh4'],
    ['echo cGFzc3dvcmQ9aHVudGVyMnh5eg== | base64 -d', 'cGFzc3dvcmQ9aHVudGVyMnh5eg'],
    ['APP_KEY=base64:Qm7Vt2Lx9Rk4Wp8Zn3Hc6Yb1Fd5Gs0Ja+Te/Ui7O=', 'Qm7Vt2Lx9Rk4Wp8Zn3Hc6Yb1'],
    ['data:\n  password: aHVudGVyMnh5eg==', 'aHVudGVyMnh5eg'],
    // JSON, down to a one-character password
    ['{"password":"x"}', '"x"'],
    ['{"password":"xy"}', '"xy"'],
    ['{"password": "hunter2xyz", "user": "me"}', 'hunter2xyz'],
    ['{"db":{"password":"hunter2xyz"}}', 'hunter2xyz'],
    ['{"password":12345678}', '12345678'],
    ['{"password":"correct horse battery staple"}', 'horse battery'],
    ['{"credentials":{"user":"a","pass":"hunter2xyz"}}', 'hunter2xyz'],
    ['{"secret_access_key":"abcd/efgh+ijkl12"}', 'abcd/efgh+ijkl12'],
    ['{"clientSecret":"abcdefgh"}', 'abcdefgh'],
    ['{ "password" : "hunter2xyz" }', 'hunter2xyz'],
    ['{password: "hunter2xyz"}', 'hunter2xyz'],
    ['{"password":["hunter2xyz"]}', 'hunter2xyz'],
    // YAML
    ['password: hunter2xyz', 'hunter2xyz'],
    ['db:\n  password: hunter2xyz\n  user: me', 'hunter2xyz'],
    ["password: 'hunter2 xyz'", 'hunter2 xyz'],
    ['  - PASSWORD=hunter2xyz', 'hunter2xyz'],
    ['session_secret: correcthorse', 'correcthorse'],
    ['client_secret: correcthorse', 'correcthorse'],
    ['auth_token: correcthorse', 'correcthorse'],
    ['Server=db;User Id=sa;Password=hunter2xyz;', 'hunter2xyz'],
  ];
  for (const [text, value] of cases) {
    for (const [where, shown] of outlets(text)) assert.equal(piece(shown, value, 6), null, `${JSON.stringify(text)} shows in the ${where}: ${shown}`);
  }
  assert.equal(label('Grep', { pattern: '{"password":"x"}' }), `Searching for "{"password":${HIDDEN}…"`);
});

test('a secret right at a cut-off shows no piece of itself: the 4,000-character read limit and each label length', () => {
  const keys = [KEYS[0][1], KEYS[4][1], KEYS[7][1], KEYS[8][1], KEYS[13][1], KEYS[14][1]];
  const named: [lead: string, value: string, check: string][] = [
    ['PASSWORD=', 'Tr0ub4dor&3xyzlongtail', 'Tr0ub4dor&3xyzlongtail'],
    ['"password": "', 'hunter2xyz"', 'hunter2xyz'],
    ['postgres://admin:', 'Pa55w0rdLong@db.internal', 'Pa55w0rdLong'],
    ['api_key=', 'abcdef123456', 'abcdef123456'],
    ['The password is ', 'hunter2xyz.', 'hunter2xyz'],
  ];
  // words, and emoji cut on any code unit: the cut can split a character pair as well as a value
  const fills = [(k: number) => 'word '.repeat(Math.ceil(k / 5)).slice(0, k), (k: number) => '😀'.repeat(Math.ceil(k / 2)).slice(0, k)];
  const sinks: [string, (s: string) => string][] = [
    ['Grep', s => label('Grep', { pattern: s })],
    ['web search', s => label('WebSearch', { query: s })],
    ['mail subject', s => label('mcp__nova__send_mail', { to: 'nova/lead.personal', subject: s })],
    ['helper', s => label('Agent', { description: s })],
    ['thought', s => thoughtLine(s) ?? ''],
    ['project', s => label('mcp__nova__list_jobs', { project: s })],
    ['service', s => label('mcp__nova__connector', { service: s, action: 'call', tool: s })],
    ['tool name', s => label(`mcp__acme__${s}`, {})],
  ];
  // just before, at and after each cut: the quoted 40 and 48, the label's 80, the thought's 120, and the 4,000 read
  const edges = [0, 1, 34, 38, 39, 40, 41, 46, 47, 48, 49, 78, 79, 80, 81, 118, 119, 120, 121, 3_960, 3_990, 3_999, 4_000, 4_001];
  const leaks: string[] = [];
  for (const fill of fills) for (const k of edges) for (const sep of [' ', '\n']) {
    const texts: [string, string][] = [...keys.map(v => [`${fill(k)}${sep}${v} tail`, v.startsWith('eyJ') ? v.split('.')[2] : v] as [string, string]), ...named.map(([lead, v, check]) => [`${fill(k)}${sep}${lead}${v} tail`, check] as [string, string])];
    for (const [text, secret] of texts) for (const [where, f] of sinks) {
      const shown = f(text);
      assert.ok(shown.isWellFormed(), `${where} at ${k}: ${JSON.stringify(shown)}`);
      const p = piece(shown, secret, secret.length < 16 ? 6 : 8);
      if (p) leaks.push(`${where} at ${k}: ${shown}`);
    }
  }
  assert.deepEqual(leaks.slice(0, 5), []);
});

/** GitHub's runner is up to twice as slow as the Mac these limits were set on: they catch a rule that blows up, not a slow machine. */
const SLOWER = process.env.GITHUB_ACTIONS ? 3 : 1;

test('labelling a 10,000-character input of more shapes takes under 20 ms: nested quotes, alternations, JSON and runs of = or :', t => {
  const units = [
    '(password|token|secret|', '(a|', '|', 'a|b', `"'\``, `"'`, `'"`, '{"a":"', '{"password":"', '{\\"password\\":\\"', '["', '{', '[', '"a":', '"=":"',
    '=:', ':=', '==', '::', '= ', ': ', '="', ':"', 'password=password=', 'password:password:', 'token:"', 'key="a', 'a\\"', '“', '”', '“a', 'a”',
    '%3D', 'password%3D', 'process.env["', '["password"] = ', ': string = ', ' := ', 'user[password]=', '- name: A\n  value: ', '|\n ', '&pw ', '!!str ',
    '<password>', 'eyJ.', 'sk-.', 'a@b:', '@:', ':@:', '//', 'a://@', ':/', 'password  is ', 'key is still ', 'the password was ', 'api key ', 'key"', 'key**:',
    'a=\n', 'x:y@z ', 'from:a@b ', 'password="', "secret:'", 'a%3D', '&a=', '?a=', 'Bearer  ', 'Basic\t', 'https://a', 'a://b@', 'a://b?', '\\u', '•••',
    '```a', '# a\n', '1. a\n', 'key: |\n ', 'key => ', 'pass phrase', 'smtpPass=', 'auth:', 'cookie:', '\ud800', '\udc00', 'e\u0301',
    // command lines, other languages and full-width signs
    'mysql -p ', 'mysql -p', 'curl -u a:', '"--password" ', '-"', '--password .', 'sqlplus a/', '\\\n', 'lftp -u a,', 'smbclient -U a%', 'docker login -p ',
    '-storepass', 'Passwort ist ', 'mot de passe ', '\u041f\u0430\u0440\u043e\u043b\u044c \u2014 ', '\u5bc6\u7801\u662f', '\u30d1\u30b9\u30ef\u30fc\u30c9\u306f', '\ube44\ubc00\ubc88\ud638\ub294 ', '\u0643\u0644\u0645\u0629 \u0627\u0644\u0645\u0631\u0648\u0631 \u0647\u064a ', '\uff1d\uff1a', '\uff50\uff41\uff53\uff53\uff57\uff4f\uff52\uff44\uff1a', 'pin: ', 'PIN_',
  ];
  const n = 10_000;
  const inputs: [string, string][] = units.map(u => [JSON.stringify(u), u.repeat(Math.ceil(n / u.length)).slice(0, n)]);
  for (const [a, b] of [['key', '='], ['a', ':'], ['password', ' '], ['"', 'a'], ['eyJ', '.'], ['sk-', '\n'], ['a', '@'], ['%', '3D'], ['*', ' '], ['-', '.'], ['=', ' '], [':', '"'], ['=', '"'], ['"', '-'], ['.', '--password '], [' ', '密码']]) {
    inputs.push([`${JSON.stringify(a)} repeated, then ${JSON.stringify(b)}`, a.repeat(n).slice(0, n - b.length) + b], [`${JSON.stringify(b)}, then ${JSON.stringify(a)} repeated`, b + a.repeat(n).slice(0, n - b.length)]);
  }
  // the tool-name rule can't cross a newline: one just inside the 4,000 characters read is its slowest input
  inputs.push(['a tool name of underscores with a newline at the read limit', `mcp__${'_'.repeat(3_990)}\nx`.padEnd(n, 'x')]);
  const calls: [string, (s: string) => unknown][] = [
    ['Grep', s => label('Grep', { pattern: s, path: s })],
    ['Glob', s => label('Glob', { pattern: s, path: s })],
    ['WebSearch', s => label('WebSearch', { query: s })],
    ['thought', s => thoughtLine(s)],
    ['mail', s => label('mcp__nova__send_mail', { to: s, subject: s })],
    ['answer', s => label('mcp__nova__answer_lead', { to: s })],
    ['Read', s => label('Read', { file_path: s })],
    ['Read .env', s => label('Read', { file_path: `${s}/.env` })],
    ['WebFetch', s => label('WebFetch', { url: `https://${s}` })],
    ['project', s => label('mcp__nova__give_objective', { project: s })],
    ['service', s => label('mcp__nova__connector', { service: s, action: 'tools', tool: s })],
    ['helper', s => label('Agent', { description: s })],
    ['tool name', s => stepLabel(s, {})],
    ['a whole message', s => stepsOf(assistant([{ type: 'thinking', thinking: s }, { type: 'tool_use', id: 'x', name: 'Grep', input: { pattern: s } }]), places)],
  ];
  let slowest = { ms: 0, what: '' };
  for (const [shape, s] of inputs) {
    assert.equal(s.length, n, shape);
    for (const [what, f] of calls) {
      let ms = Infinity;
      for (let i = 0; i < 3; i++) { const t0 = performance.now(); f(s); ms = Math.min(ms, performance.now() - t0); }
      if (ms > slowest.ms) slowest = { ms, what: `${what} of ${shape}` };
    }
  }
  t.diagnostic(`slowest: ${slowest.what}, ${slowest.ms.toFixed(2)} ms`);
  assert.ok(slowest.ms < 20 * SLOWER, `${slowest.what} took ${slowest.ms.toFixed(1)} ms`);
});

// ---------- found in the retest: these fail until the labeller is fixed ----------

test('a secret set in code shows none of itself: by index, with :=, and after a type', () => {
  // a thinking summary quotes the line that sets a secret; the name is a secret's, only a bracket, a type or ":" stands between
  const cases: [text: string, value: string][] = [
    ['process.env["DB_PASSWORD"] = "hunter2xyz"', 'hunter2xyz'],
    ["settings.py sets os.environ['DB_PASSWORD'] = 'hunter2xyz' for local runs.", 'hunter2xyz'],
    ['ENV["SECRET_KEY_BASE"] = "abcdef123456"', 'abcdef123456'],
    ['config["password"] = "hunter2xyz" is hard-coded in app.js.', 'hunter2xyz'],
    ['The form posts user[password]=hunter2xyz to /login.', 'hunter2xyz'],
    ['main.go has dbPassword := "hunter2xyz" hard-coded.', 'hunter2xyz'],
    ['const password: string = "hunter2xyz";', 'hunter2xyz'],
    ['PASSWORD: str = "hunter2xyz"', 'hunter2xyz'],
  ];
  const leaks = cases.flatMap(([text, value]) => outlets(text).filter(([, shown]) => piece(shown, value, 6)).map(([where, shown]) => `${where}: ${shown}`));
  assert.deepEqual(leaks, []);
});

test('JSON with escaped quotes keeps its secret hidden: JSON inside a string, and a quote inside the value', () => {
  const cases: [text: string, value: string][] = [
    ['The log line is {"event":"login","body":"{\\"password\\":\\"hunter2xyz\\"}"} at 10:02.', 'hunter2xyz'],
    ['The request body was {\\"api_key\\": \\"abcdef123456\\"} in the trace.', 'abcdef123456'],
    ['The fixture has {"password":"hun\\"ter2xyz"} in it.', 'ter2xyz'],
  ];
  const leaks = cases.flatMap(([text, value]) => outlets(text).filter(([, shown]) => piece(shown, value, 6)).map(([where, shown]) => `${where}: ${shown}`));
  assert.deepEqual(leaks, []);
});

test('a value in typographic quotes is blanked whole, like one in straight quotes', () => {
  const cases: [text: string, value: string][] = [
    ['The config sets password: “correct horse battery staple” for staging.', 'horse battery staple'],
    ['The env has DB_PASSWORD=“correct horse battery” in it.', 'horse battery'],
    ['password: ‘correct horse battery’', 'horse battery'],
  ];
  const leaks = cases.flatMap(([text, value]) => outlets(text).filter(([, shown]) => piece(shown, value, 6)).map(([where, shown]) => `${where}: ${shown}`));
  assert.deepEqual(leaks, []);
});

test('a key wrapped onto a second line shows none of its tail, and a thought never falls through to the tail alone', () => {
  const wrapped: [text: string, tail: string][] = [
    ['ghp_Qm7Vt2Lx9Rk4Wp8Zn3H\nc6Yb1Fd5Gs0JaTeU', 'c6Yb1Fd5Gs0JaTeU'],
    ['sk-ant-api03-Qm7Vt2Lx9Rk4Wp8Zn\n3Hc6Yb1Fd5Gs0JaTe', '3Hc6Yb1Fd5Gs0JaTe'],
    ['OPENAI_API_KEY=sk-proj-Rk4Wp8Zn3H\nc6Yb1Fd5Gs0JaT', 'c6Yb1Fd5Gs0JaT'],
    ['`ghp_Qm7Vt2Lx9Rk4Wp8Zn3H`\nc6Yb1Fd5Gs0JaTeU is the rest.', 'c6Yb1Fd5Gs0JaTeU'],
  ];
  const leaks = wrapped.flatMap(([text, tail]) => outlets(text).filter(([, shown]) => piece(shown, tail)).map(([where, shown]) => `${where}: ${shown}`));
  assert.deepEqual(leaks, []);
});

test('a key in a long file name is blanked before the path is shortened, so its tail never shows', () => {
  // a path is shortened from its start; done before redaction, that cuts the "sk-" or "ghp_" the key is known by
  const names = [`${KEYS[0][1]}-copy-of-backup.txt`, `${KEYS[4][1]}-copy-of-backup-file-from-prod.txt`, `backup-${KEYS[7][1]}-from-the-prod-server.txt`];
  const leaks: string[] = [];
  for (const name of names) {
    for (const [tool, input] of [['Read', { file_path: `${home}/Downloads/${name}` }], ['Read', { file_path: `${M}/fixtures/${name}` }], ['Grep', { pattern: 'x', path: `${M}/${name}` }], ['Read', { file_path: `${M}/${name}/.env` }]] as const) {
      const l = label(tool, input);
      const key = KEYS.find(([, v]) => name.includes(v))![1];
      if (piece(l, key)) leaks.push(`${tool} ${JSON.stringify(input)}: ${l}`);
    }
  }
  assert.deepEqual(leaks, []);
});

// ---------- a password on a command line, in another language, or behind a full-width sign ----------

/** Every place a piece of text an agent wrote is shown: the outlets above, and a report's or an error's line. */
const shownIn = (text: string): [where: string, shown: string][] => [...outlets(text), ['report or error line', clean(text, 300)]];

test('a password on a command line shows none of itself: curl -u, mysql -p, --password, sshpass -p, DB and FTP clients', () => {
  const pw = 'Zq9vW4kd';
  const commands = [
    // curl and other clients that take "user:password"
    `curl -u admin:${pw} https://status.example.com`, `curl --user admin:${pw} https://x`, `curl --user=admin:${pw} x`, `curl -uadmin:${pw} x`,
    `curl -sS -u "admin:${pw}" x`, `curl "-u" "admin:${pw}" x`, `curl --proxy-user p:${pw} x`, `http -a admin:${pw} example.org`,
    `lftp -u deploy,${pw} ftp.example.com`, `smbclient //host/share -U deploy%${pw}`,
    // mysql and MariaDB: -pPASS, -p PASS, -p'PASS', --password=PASS
    `mysql -u root -p${pw} prod`, `mysql -u root -p ${pw} prod`, `mysql -u root -p'${pw}' prod`, `mysql -u root --password="${pw}"`,
    `mysqldump -uroot -p${pw} db > dump.sql`, `mariadb -p${pw}`, `/usr/local/bin/mysql -p${pw}`, `docker exec db mysql -uroot -p${pw} -e "select 1"`,
    `mysql "-p" "${pw}" db`,
    // --password and its kin, for any program
    `psql --password ${pw} -h db prod`, `some-tool --password=${pw}`, `"--password" "${pw}"`, `tool --db-password ${pw}`, `tool --pass ${pw}`,
    `wget --ftp-password ${pw} ftp://x`, `keytool -storepass ${pw} -list`, `openssl enc -pass pass:${pw}`, `tool --api-key ${pw}`, `tool --token=${pw}`, `tool --dbPassword ${pw}`,
    // sshpass, DB and FTP clients, archives, logins
    `sshpass -p ${pw} ssh deploy@db.example.com`, `sshpass -p${pw} ssh x`, `sqlcmd -S db -U sa -P ${pw}`, `sqlcmd -P${pw}`, `bcp t out f.dat -U sa -P ${pw}`,
    `mongosh -u admin -p ${pw} --authenticationDatabase admin`, `redis-cli -a ${pw} ping`, `ldapsearch -D cn=admin -w ${pw}`, `ncftp -u deploy -p ${pw} host`,
    `zip -P ${pw} out.zip f`, `7z a -p${pw} out.7z f`, `sqlplus scott/${pw}@orcl`, `docker login -u me -p ${pw} registry.example.com`,
    // a command carried on to the next line with "\"
    `mysql -h db \\\n  -u root \\\n  -p${pw} prod`, `sshpass -p \\\n  ${pw} ssh x`,
    // a password in the environment or a URL
    `PGPASSWORD=${pw} psql -h db`, `MYSQL_PWD=${pw} mysql -u root`, `git clone https://deploy:${pw}@github.com/acme/app.git`, `deploy:${pw}@db.internal`,
  ];
  const leaks: string[] = [];
  for (const c of commands) {
    for (const text of [c, `I'll run \`${c}\` to check the database.`, `**Trying \`${c}\`**\n\nThen the next one.`, `Should I run \`${c}\` against prod?`, `Command failed: ${c}\nERROR 1045`]) {
      for (const [where, shown] of shownIn(text)) if (shown.includes(pw)) leaks.push(`${where}: ${JSON.stringify(text)} → ${shown}`);
    }
    // between blanks too, not only because what is shown stops at the first one
    if (redact(c).includes(pw)) leaks.push(`redact: ${JSON.stringify(c)} → ${redact(c)}`);
  }
  assert.deepEqual(leaks, []);
  // the command shows up to its password, as every label does
  assert.equal(clean(`curl -u admin:${pw} https://status.example.com/health`, 300), `curl -u admin:${HIDDEN}…`);
  assert.equal(label('Grep', { pattern: `mysql -u root -p${pw} prod` }), `Searching for "mysql -u root -p${HIDDEN}…"`);
  assert.equal(label('WebSearch', { query: `psql --password ${pw} -h db prod` }), `Searching the web for "psql --password ${HIDDEN}…"`);
  assert.equal(thoughtLine(`I'll run \`sshpass -p ${pw} ssh deploy@db\` next.`), `I'll run sshpass -p ${HIDDEN}…`);
});

test('a password named in another language, or after a full-width sign, shows none of itself, and the text before it shows as written', () => {
  const pw = 'Kx7mPq9w';
  const said = [
    `Das Passwort ist ${pw} für die Datenbank.`, `Das Kennwort lautet ${pw}.`, `Kennwort: ${pw}`, `DB_KENNWORT=${pw}`, `Passwort=${pw}`,
    `Le mot de passe est ${pw} pour la base.`, `mot_de_passe: ${pw}`, `La contraseña es ${pw} para la base.`, `contraseña=${pw}`, `A senha é ${pw} para o banco.`, `senha: ${pw}`,
    `Het wachtwoord is ${pw} voor de database.`, `Пароль: ${pw} для базы.`, `пароль — ${pw}`, `密码是${pw}，用于数据库。`, `密碼：${pw}`, `パスワードは${pw}です。`,
    `비밀번호는 ${pw} 입니다.`, `كلمة المرور هي ${pw} للقاعدة.`, `पासवर्ड: ${pw}`,
    // English synonyms
    `The passphrase is ${pw}.`, `passcode: ${pw}`, `pwd=${pw}`, `The PIN is 4821.`, `PIN code: 4821`, `"pin": "4821"`,
    // full-width and compatibility signs, and a full-width name
    `PASSWORD＝${pw} in the file.`, `password：${pw} in the file.`, `password﹕${pw}`, `password﹦${pw}`, `ｐａｓｓｗｏｒｄ: ${pw}`, `API_KEY＝${pw}`,
  ];
  const leaks: string[] = [];
  for (const text of said) {
    const secret = text.includes('4821') ? '4821' : pw;
    for (const [where, shown] of shownIn(text)) if (shown.includes(secret)) leaks.push(`${where}: ${JSON.stringify(text)} → ${shown}`);
  }
  assert.deepEqual(leaks, []);
  // a full-width sign is read as "=" or ":", and shown as it was written, cut where the English form is
  assert.equal(clean(`PASSWORD＝${pw} in the file.`, 300), `PASSWORD＝${HIDDEN}…`);
  assert.equal(clean(`password：${pw} in the file.`, 300), `password：${HIDDEN}…`);
  assert.equal(clean(`ｐａｓｓｗｏｒｄ: ${pw}`, 300), `ｐａｓｓｗｏｒｄ: ${HIDDEN}`);
  assert.equal(thoughtLine(`密码是${pw}，用于数据库。`), `密码是${HIDDEN}…`);
  assert.equal(thoughtLine(`Das Passwort ist ${pw} für die Datenbank.`), `Das Passwort ist ${HIDDEN}…`);
  assert.equal(redact(`Note: PASSWORD＝${pw}`), `Note: PASSWORD＝${HIDDEN}`);
});

test('ordinary words about passwords, commands and PINs are kept whole', () => {
  const plain = [
    'the password field is required', 'run mysql -u root', 'pin the version', 'Pin the version to 1.2.3.', 'pin: stable', 'pin is required', 'Keep the spinner pinned.',
    'run mysql -p to be asked for it', 'the --password flag is deprecated', 'pass --token to the CLI', 'psql --password -h db prod', 'docker login --password-stdin',
    'npm run build -- --password-file ./pw.txt', 'docker run -p 8080:80 nginx', 'ssh -p 2222 deploy@host', 'psql -h db -p 5432 prod', 'curl -u admin https://x.example.com',
    'curl -s https://example.com | jq .', 'zip -r out.zip src', 'git commit -m "fix password check"', 'the key is to read it twice', 'openssl rand -hex 16',
    'redis-cli -h cache ping', 'sqlplus / as sysdba', 'mysql -u root\nprod is the database', 'The PIN code screen is next.', 'the passcode screen', 'The pwd command prints the folder.',
    'Das Passwort ist erforderlich.', 'Le mot de passe est requis.', 'La contraseña es obligatoria.', 'Пароль обязателен.', '密码是必需的。', 'パスワードが必要です。', '비밀번호를 입력하세요.',
  ];
  const changed: string[] = [];
  for (const s of plain) {
    const c = clean(s, 300), t = thoughtLine(s) ?? '';
    if (c !== s.replace(/\s+/g, ' ') || t.includes(HIDDEN) || redact(s) !== s) changed.push(`${JSON.stringify(s)} → ${c} | ${t}`);
  }
  assert.deepEqual(changed, []);
});

test('the command-line and other-language rules read a 100,000-character text once: under 50 ms each', () => {
  // runs that make a regex that ends in "$", or one tried at every word, start again from each character
  const n = 100_000;
  const shapes: [string, string][] = [
    ['a flag, then a run of quotes that does not end it', `-${'"'.repeat(n - 2)}x`],
    ['a password flag, then a run of dots that does not end the next word', `--password ${'.'.repeat(n - 12)}x`],
    ['mysql -p, again and again', 'mysql -p '.repeat(n / 9)],
    ['curl -u a:, again and again', 'curl -u a:'.repeat(n / 10)],
    ['sqlplus a/a/a/…', `sqlplus ${'a/'.repeat(n / 2)}`],
    ['"\\" and new lines', `mysql ${'\\\n'.repeat(n / 2)}`],
    ['-pass-pass-…', `-${'pass-'.repeat(n / 5)}`],
    ['PIN_PIN_…=', `${'PIN_'.repeat(n / 4)}=1`],
    ['Passwort ist …', 'Passwort ist '.repeat(n / 13)],
    ['Пароль — …', 'Пароль — '.repeat(n / 9)],
    ['密码是…', '密码是'.repeat(n / 3)],
    ['full-width signs', '＝：'.repeat(n / 2)],
    ['a full-width name and sign', 'ｐａｓｓｗｏｒｄ：'.repeat(n / 9)],
    ['"password", spaces, then 是', `password${' '.repeat(n - 9)}是`],
  ];
  const slow: string[] = [];
  for (const [shape, s] of shapes) {
    let ms = Infinity;
    for (let i = 0; i < 3; i++) { const t0 = performance.now(); redact(s); ms = Math.min(ms, performance.now() - t0); }
    if (ms >= 50 * SLOWER) slow.push(`${shape}: ${ms.toFixed(1)} ms`);
  }
  assert.deepEqual(slow, []);
});

// ---------- a password as an option, behind an escaped or look-alike sign, or right after its name ----------

test('a password given as an option shows none of itself: publishing and deploy commands, --otp, --_auth, --*authToken, secrets set', () => {
  const pw = 'Hq4vR8nTz', otp = '492817';
  const commands = [
    // publishing a package: -p and its kin after the command that publishes
    `twine upload -u sam -p ${pw} dist/*`, `twine upload --password ${pw} dist/*`, `poetry publish -u sam -p ${pw}`, `poetry publish --build -p ${pw}`,
    `uv publish --password ${pw}`, `uv publish -p ${pw}`, `uv publish -t ${pw}`, `uv publish --token=${pw}`, `pdm publish -u sam -P ${pw}`,
    `hatch publish -u __token__ -a ${pw}`, `vsce publish -p ${pw}`, `ovsx publish -p ${pw}`, `dotnet nuget push app.nupkg -k ${pw} -s https://api.nuget.org/v3/index.json`,
    `cargo publish --token ${pw}`, `docker login -u me --password ${pw}`, `cf login -u me -p ${pw}`, `oc login -u me -p ${pw}`,
    // one-time codes and npm's auth options
    `npm publish --otp ${otp}`, `npm publish --otp=${otp}`, `gem push app.gem --otp ${otp}`,
    `npm publish --//registry.npmjs.org/:_authToken ${pw}`, `npm publish --//registry.npmjs.org/:_authToken=${pw}`, `npm i -g @acme/cli --_auth ${pw}`,
    `npm i -g @acme/cli --_authToken=${pw}`, `yarn npm publish --npmAuthToken ${pw}`, `npm config set //registry.npmjs.org/:_authToken ${pw}`, `yarn config set npmAuthToken ${pw}`,
    // a secret set for a deploy, as a word or after "="
    `fly secrets set DB_PASSWORD ${pw}`, `fly secrets set DB_PASSWORD=${pw} API_KEY=${pw}`, `flyctl secrets set STRIPE_KEY ${pw} --app web`,
    `gh secret set DEPLOY_KEY --body ${pw}`, `gh secret set DEPLOY_KEY -b ${pw}`, `gh secret set DEPLOY_KEY -b${pw}`, `doppler secrets set DB_PASS ${pw}`,
    `supabase secrets set DB_PASS=${pw}`, `kubectl create secret generic db --from-literal=pass=${pw}`, `aws configure set aws_secret_access_key ${pw}`,
    `tool --secret-access-key ${pw}`, `tool --pat ${pw}`,
  ];
  const leaks: string[] = [];
  for (const c of commands) {
    const secret = c.includes(otp) ? otp : pw;
    for (const text of [c, `I'll run \`${c}\` to publish it.`, `**Trying \`${c}\`**\n\nThen the next one.`, `Should I run \`${c}\` now?`, `Command failed: ${c}\nERROR 401`]) {
      for (const [where, shown] of shownIn(text)) if (shown.includes(secret)) leaks.push(`${where}: ${JSON.stringify(text)} → ${shown}`);
    }
    // between blanks too, not only because what is shown stops at the first one
    if (redact(c).includes(secret)) leaks.push(`redact: ${JSON.stringify(c)} → ${redact(c)}`);
  }
  assert.deepEqual(leaks, []);
  // the command shows up to its password
  assert.equal(clean(`twine upload -u sam -p ${pw} dist/*`, 300), `twine upload -u sam -p ${HIDDEN}…`);
  assert.equal(clean(`fly secrets set DB_PASSWORD ${pw}`, 300), `fly secrets set DB_PASSWORD ${HIDDEN}`);
  assert.equal(clean(`npm publish --otp ${otp}`, 300), `npm publish --otp ${HIDDEN}`);
});

test('options and secrets commands that carry no password are kept whole', () => {
  const plain = [
    'uv run -p 3.12 pytest', 'poetry run pytest -p no:cacheprovider', 'twine check dist/*', 'npm publish --access public', 'npm i -g @acme/cli',
    'fly secrets list', 'gh secret list', 'gh secret set DEPLOY_KEY < key.txt', 'Run fly secrets set to add one.', 'fly deploy --app web',
    'dotnet run -k', 'docker run -p 8080:80 nginx', 'cd --path /tmp', 'tool --compat strict', 'kubectl get secrets',
  ];
  const changed = plain.filter(s => clean(s, 300) !== s || redact(s) !== s).map(s => `${JSON.stringify(s)} → ${clean(s, 300)}`);
  assert.deepEqual(changed, []);
});

test('a password behind an escaped or encoded sign, an unseen character or a look-alike sign shows none of itself, and the text before it shows as written', () => {
  const pw = 'Hq4vR8nTz';
  const cases = [
    // escaped and encoded signs and quotes: JSON escapes, a URL's percent signs, HTML's entities
    `Config: {\\u0022password\\u0022:\\u0022${pw}\\u0022}`, `Config: {\\"password\\":\\"${pw}\\"}`, `Posted password\\u003d${pw} to the form.`, `password\\x3d${pw}`,
    `The login body was user=sam&password%3D${pw}.`, `password%3d${pw}`, `password%EF%BC%9D${pw}`, `%70assword=${pw}`,
    `The page shows password&#61;${pw} in a hidden field.`, `password&#x3D;${pw}`, `password&equals;${pw}`, `password&colon; ${pw}`, `&quot;password&quot;: &quot;${pw}&quot;`,
    // characters nobody sees, inside the word or before its sign
    `The pass​word is ${pw}.`, `PASSWORD​=${pw}`, `pass­word=${pw}`, `password⁠=${pw}`, `pass﻿word: ${pw}`, `pass\u{e0020}word: ${pw}`,
    `passㅤword ${pw}`, `pass\ud800word: ${pw}`, `pass\udc00word is ${pw}`,
    // signs that look like "=" or ":"
    `password﹦${pw}`, `password꞉${pw}`, `password∶${pw}`, `passwordː${pw}`, `password։${pw}`, `password≔${pw}`, `password꞊${pw}`,
  ];
  const leaks: string[] = [];
  for (const text of cases) {
    for (const [where, shown] of shownIn(text)) if (shown.includes(pw)) leaks.push(`${where}: ${JSON.stringify(text)} → ${shown}`);
    if (redact(text).includes(pw)) leaks.push(`redact: ${JSON.stringify(text)} → ${redact(text)}`);
  }
  assert.deepEqual(leaks, []);
  // what comes before the password shows as it was written; an unseen character is left out of what is shown
  assert.equal(clean(`The login body was user=sam&password%3D${pw}. Sent.`, 300), `The login body was user=sam&password%3D${HIDDEN}…`);
  assert.equal(clean(`The page shows password&#61;${pw} in a hidden field.`, 300), `The page shows password&#61;${HIDDEN}…`);
  assert.equal(clean(`password﹦${pw}`, 300), `password﹦${HIDDEN}`);
  assert.equal(clean(`The pass​word is ${pw}.`, 300), `The password is ${HIDDEN}…`);
  assert.equal(thoughtLine(`The pass­word is ${pw}.`), `The password is ${HIDDEN}…`);
  assert.equal(redact(`Posted password\\u003d${pw} to the form.`), `Posted password\\u003d${HIDDEN} to the form.`);
  // a value whose escapes are what make it look like a secret is blanked too: the text as written is read first
  assert.equal(clean('The password p%20ss works.', 300), `The password ${HIDDEN}…`);
  // nothing unseen is carried into a label, even with no secret in it
  assert.equal(clean('a​b\u{e0041}\u{e0042}c️ d', 300), 'abc d');
});

test('a secret right after its name with no sign shows none of itself', () => {
  const pw = 'Hq4vR8nTz', mixed = 'QwErTyUiOp', sign = 'hunter!pass';
  const cases: [text: string, secret: string][] = [
    [`Password ${pw} works now.`, pw], [`The secret ${pw} is in the vault.`, pw], [`passphrase ${pw} unlocks the key.`, pw], [`apikey ${pw} for staging.`, pw],
    [`Sent x-api-key ${pw} with the request.`, pw], [`passwd ${pw} for root.`, pw], [`pw: ${pw}`, pw], [`Use token \`${pw}\` for the deploy.`, pw],
    [`password -> ${pw}`, pw], [`password => ${pw}`, pw], [`password ⇒ ${pw}`, pw], [`password → ${pw}`, pw],
    [`Set ‘password’ to ‘${pw}’ in the config.`, pw], [`Set "password" to "${pw}".`, pw], [`Set the password to ${pw}.`, pw], [`**Password** ${pw}`, pw],
    [`the API key ${pw}`, pw], [`my_password ${pw}`, pw], [`dbPassword ${pw}`, pw], [`clientSecret ${pw}`, pw], [`auth token ${pw}`, pw],
    [`Das Passwort ${pw}`, pw], [`пароль ${pw}`, pw], [`数据库密码 ${pw}`, pw],
    // no digit: capitals and small letters mixed in 8 characters or more, or a sign inside
    [`Password ${mixed} works now.`, mixed], [`the secret ${sign} is set`, sign],
    // an Authorization header's token, even in plain letters
    ['Authorization: Token abcdefghijk', 'abcdefghijk'],
  ];
  const leaks: string[] = [];
  for (const [text, secret] of cases) {
    for (const [where, shown] of shownIn(text)) if (shown.includes(secret)) leaks.push(`${where}: ${JSON.stringify(text)} → ${shown}`);
    if (redact(text).includes(secret)) leaks.push(`redact: ${JSON.stringify(text)} → ${redact(text)}`);
  }
  assert.deepEqual(leaks, []);
  assert.equal(clean(`Password ${pw} works now.`, 300), `Password ${HIDDEN}…`);
  assert.equal(thoughtLine(`Use token \`${pw}\` for the deploy.`), `Use token ${HIDDEN}…`);
  assert.equal(clean(`password ⇒ ${pw}`, 300), `password ⇒ ${HIDDEN}`);
});

test('ordinary words after a password, secret, token or key stay', () => {
  const plain = [
    'the password field is required', 'reset your password', 'the secret sauce', 'token bucket', 'Token bucket rate limiting', 'Password manager is open.',
    'The password reset email was sent.', 'the secret manager', 'The token expired.', 'token limits', 'the API key rotation', 'key insight: read it twice',
    'the primary key (id)', 'Set the password to something stronger.', 'tokens.map(token => token.id)', 'passwords and tokens are kept in the vault',
    'a password-protected file', 'Secret Santa', 'the apiKey field', 'the auth token header', 'the token is valid',
    'Use the token bucket', 'Pass the secret along', 'the key to success', 'password: string',
  ];
  const changed: string[] = [];
  for (const s of plain) {
    const c = clean(s, 300), t = thoughtLine(s) ?? '';
    if (c !== s || t.includes(HIDDEN) || redact(s) !== s) changed.push(`${JSON.stringify(s)} → ${c} | ${t}`);
  }
  assert.deepEqual(changed, []);
  // a sign after the name is the other rules' to judge, and is never blanked as if it were the value
  assert.equal(redact('password = hunter2xyz'), `password = ${HIDDEN}`);
  assert.equal(redact('dbPassword := "hunter2xyz" here'), `dbPassword := ${HIDDEN} here`);
});

test('the escapes, unseen characters, look-alike signs and the rules for options and a name with no sign read a long text once: under 50 ms each', ctx => {
  // this thread's own time, the best of three, so other suites on the machine don't count
  const time = (f: () => unknown) => {
    f();
    let best = Infinity;
    for (let i = 0; i < 3; i++) { const c0 = process.threadCpuUsage(); f(); const c = process.threadCpuUsage(c0); best = Math.min(best, (c.user + c.system) / 1000); }
    return best;
  };
  const shapes: Record<string, (n: number) => string> = {
    '%3D': n => 'password%3D'.repeat(n / 11), '% alone, after a character past ASCII': n => `é${'%'.repeat(n)}`, '%EF%BC%9D': n => 'password%EF%BC%9D'.repeat(n / 17),
    '&#61;': n => 'password&#61;'.repeat(n / 13), '& alone': n => `é${'&'.repeat(n)}`, '&amp;': n => '&amp;'.repeat(n / 5),
    '\\u003d': n => 'password\\u003d'.repeat(n / 14), '\\ alone': n => `é${'\\'.repeat(n)}`, '\\ud800': n => '\\ud800'.repeat(n / 6),
    'zero-width spaces': n => '​'.repeat(n), 'pass​word is': n => 'pass​word is '.repeat(n / 17), 'lone surrogates': n => '\ud800'.repeat(n),
    'look-alike signs': n => '﹦꞉∶'.repeat(n / 3), 'one letter, marks of two classes': n => `a${'̖́'.repeat(n / 2)}`,
    'password=, then marks': n => `password=a${'̖́'.repeat(n / 2)}`, 'a letter and a mark': n => 'á'.repeat(n / 2),
    'a character NFKC makes long': n => 'ﷺ'.repeat(n), 'ASCII and full-width, by turns': n => 'a＝'.repeat(n / 2),
    'password field': n => 'password field '.repeat(n / 15), 'password, then spaces': n => `password${' '.repeat(n)}`, "password, then quotes": n => `password${"'".repeat(n)}`,
    'password ->': n => 'password -> '.repeat(n / 12), 'password->password->…': n => 'password->'.repeat(n / 10), 'password to': n => 'password to '.repeat(n / 12),
    'password, then one long word': n => `password ${'a-'.repeat(n / 2)}`, 'password, then (((': n => `password ${'('.repeat(n)}`, 'password a)))': n => `password a${')'.repeat(n)}`,
    '密码→': n => '密码→'.repeat(n / 3), dbPassword: n => 'dbPassword '.repeat(n / 11), 'Token abcdef': n => 'Token abcdef '.repeat(n / 13),
    'fly secrets set': n => 'fly secrets set '.repeat(n / 16), 'secrets set A B B B': n => `fly secrets set A ${'B '.repeat(n / 2)}`,
    'gh secret --body': n => 'gh secret set N --body '.repeat(n / 23), '-bx -bx': n => `gh secret set N ${'-bx '.repeat(n / 4)}`,
    '--_authToken': n => '--_authToken '.repeat(n / 13), 'a long flag': n => `--${'x:'.repeat(n / 2)}_authToken X`,
  };
  const slow: string[] = [];
  let worst = 0, slowest = '';
  for (const [shape, make] of Object.entries(shapes)) {
    // the rules on 100,000 characters at once, and each label, which reads 4,000 of them, on a million
    const at100k = make(100_000), at1m = make(1_000_000);
    for (const [what, ms] of [['redact × 100k', time(() => redact(at100k))], ['label × 1M', time(() => clean(at1m, 300))], ['thought × 1M', time(() => thoughtLine(at1m))]] as const) {
      if (ms > worst) { worst = ms; slowest = `${what} on ${shape}`; }
      if (ms >= 50 * SLOWER) slow.push(`${what} on ${shape}: ${ms.toFixed(1)} ms`);
    }
  }
  ctx.diagnostic(`slowest: ${slowest}, ${worst.toFixed(1)} ms of this thread's time`);
  assert.deepEqual(slow, []);
});
