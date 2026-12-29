// The nova command. Talks to the running daemon for live things, and edits
// nova.config.json for setup (restart Nova to apply).
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { editConfig, expandHome, loadConfig, novaHome } from './config.ts';
import { qrTerminal } from './qr.ts';

const USAGE = `nova — your agent harness

  nova start                      run Nova in this terminal
  nova open                       open the control center in your browser (a link that works once)
  nova say <text…>                talk to Nova
  nova status                     what is running and waiting
  nova approve <id> | reject <id> decide an approval
  nova cancel <job>               cancel a job
  nova jobs                       recent jobs
  nova job <id>                   one job: steps, board, gates
  nova mail [n]                   the latest mail
  nova accounts                   logins and usage
  nova phone pair                 pair a phone: a QR code and a code that works once, for five minutes
  nova phone list                 paired phones, and when each was last seen
  nova phone revoke <id|name>     cut a phone off at once

  nova project add <name> <path> [--base main] [--check "<cwd>:<command>"]…
  nova assign <project> <account> [<account>…]
  nova account add <name> [label]`;

async function call(path: string, init: RequestInit = {}) {
  const cfg = loadConfig();
  const notRunning = () => new Error(`Nova isn't running on port ${cfg.port}. Start it with ./bin/nova start in Nova's folder, and leave it running.`);
  // no token yet means no start yet
  let token: string, r: Response;
  try { token = readFileSync(join(novaHome(), 'token'), 'utf8').trim(); } catch { throw notRunning(); }
  try { r = await fetch(`http://127.0.0.1:${cfg.port}${path}`, { ...init, headers: { 'x-nova-token': token, 'content-type': 'application/json' } }); } catch { throw notRunning(); }
  const body = await r.json();
  if (!r.ok) throw new Error(body.error ?? r.statusText);
  return body;
}

async function cli(argv: string[]) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'start': { const { main } = await import('./main.ts'); await main(); return; }
    case 'open': {
      // the page itself carries the token, so a browser gets it only through a link that works once, for two minutes
      const { url } = await call('/api/links', { method: 'POST' });
      if (spawnSync('open', [url]).status !== 0) console.log(`Open this within two minutes; it works once:\n${url}`);
      return;
    }
    case 'say': {
      const text = rest.join(' ').trim();
      if (!text) throw new Error('say what?');
      const r = await call('/api/say', { method: 'POST', body: JSON.stringify({ text }) });
      console.log(r.reply ?? 'Nova is on it. Its answer will show on the dashboard and in: nova status');
      return;
    }
    case 'status': {
      const s = await call('/api/state');
      console.log(s.status);
      for (const a of s.approvals) console.log(`  approval #${a.id} ${a.agent}: ${a.summary}`);
      const last = s.chat.filter((c: any) => c.who !== 'ziad').slice(-3);
      for (const c of last) console.log(`  ${c.who}: ${c.text.split('\n')[0].slice(0, 160)}`);
      return;
    }
    case 'approve': case 'reject': {
      const id = Number(rest[0]);
      if (!id) throw new Error(`nova ${cmd} <id>`);
      const r = await call(`/api/approvals/${id}`, { method: 'POST', body: JSON.stringify({ approve: cmd === 'approve' }) });
      console.log(`${r.status} #${r.id}: ${r.summary}`);
      return;
    }
    case 'cancel': { await call(`/api/jobs/${Number(rest[0])}/cancel`, { method: 'POST' }); console.log('Cancelled.'); return; }
    case 'jobs': {
      const s = await call('/api/state');
      for (const j of s.jobs) console.log(`${String(j.id).padStart(4)}  ${j.project.padEnd(12)} ${(j.status + '/' + j.phase).padEnd(22)} ${j.title}${j.pr_url ? '  ' + j.pr_url : ''}`);
      return;
    }
    case 'job': {
      const j = await call(`/api/jobs/${Number(rest[0])}`);
      console.log(`Job ${j.id}: ${j.title} — ${j.status}/${j.phase}${j.pr_url ? ' — ' + j.pr_url : ''}\n${j.kind === 'expert' ? "An expert's task" : j.kind === 'coordinator' ? "The lead's job" : `Lead ${j.lead}, from before team mode was cut`}\nGoal: ${j.brief.goal}`);
      for (const s of j.steps) console.log(`  ${s.key} (${s.role}) ${s.status}${s.report?.summary ? ' — ' + s.report.summary.slice(0, 200) : ''}`);
      console.log('\nBoard:');
      for (const b of j.board) console.log(`  ${b.kind} · ${b.author}: ${b.text.split('\n')[0].slice(0, 200)}`);
      return;
    }
    case 'mail': {
      const rows = (await call('/api/mail')).slice(0, Number(rest[0] ?? 15));
      for (const m of rows) console.log(`#${m.id} ${new Date(m.at).toLocaleTimeString()} ${m.from_addr} → ${m.to_addr} [${m.kind}] ${m.subject}`);
      return;
    }
    case 'accounts': {
      const s = await call('/api/state');
      for (const u of s.usage) console.log(`${u.label.padEnd(12)} ${u.status ?? 'unknown'}  5h ${pct(u.fiveHour)}  week ${pct(u.sevenDay)}`);
      return;
    }
    case 'phone': case 'phones': {
      const [sub, ...args] = rest;
      if (sub === 'pair') {
        const r = await call('/api/phones/pair', { method: 'POST' });
        const until = new Date(r.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        console.log(`${qrTerminal(r.qr)}\n\nCode: ${r.code.slice(0, 4)}-${r.code.slice(4)}   (works once, until ${until})\n`);
        console.log(`On the iPhone: scan the QR code, or open ${r.url.split('#')[0]} in Safari. Share → Add to Home Screen,\nthen open Nova from the Home Screen and enter the code.`);
        return;
      }
      if (sub === 'list' || (!sub && cmd === 'phones')) {
        const r = await call('/api/phones');
        if (!r.on) console.log('Phone access is off: add "phone" to nova.config.json and restart Nova.');
        else console.log(`Phones reach Nova at ${r.address ?? `http://127.0.0.1:${r.port} (no tailnet name set yet)`}`);
        for (const p of r.phones) console.log(`  #${p.id} ${p.name}  paired ${new Date(p.paired_at).toLocaleString()}  last seen ${p.last_seen ? new Date(p.last_seen).toLocaleString() : 'never'}`);
        if (!r.phones.length) console.log('  No phone is paired.');
        return;
      }
      if (sub === 'revoke' && args.length) {
        const who = args.join(' ');
        const { phones } = await call('/api/phones');
        const hit = phones.filter((p: any) => String(p.id) === who.replace(/^#/, '') || p.name.toLowerCase() === who.toLowerCase());
        if (hit.length !== 1) throw new Error(hit.length ? `${hit.length} phones are called ${who}: give the number (nova phone list)` : `no phone ${who} (nova phone list)`);
        await call(`/api/phones/${hit[0].id}/revoke`, { method: 'POST' });
        console.log(`Cut off ${hit[0].name}. Its token no longer works.`);
        return;
      }
      throw new Error('nova phone pair | list | revoke <id|name>');
    }
    case 'project': {
      if (rest[0] !== 'add' || !rest[1] || !rest[2]) throw new Error('nova project add <name> <path> [--base main] [--check "<cwd>:<command>"]');
      const [, name, path] = rest;
      const opts = flags(rest.slice(3));
      editConfig(raw => {
        if (raw.projects[name]) throw new Error(`project ${name} already exists`);
        raw.projects[name] = { path: resolve(expandHome(path)), base: opts.base?.[0] ?? 'main', accounts: [raw.novaAccount], setup: [], requiredChecks: (opts.check ?? []).map(c => { const i = c.indexOf(':'); return { cwd: i > 0 ? c.slice(0, i) : '.', command: i > 0 ? c.slice(i + 1) : c }; }) };
      });
      console.log(`Added ${name} on your Nova account. Assign more accounts with: nova assign ${name} <account> …  Restart Nova to apply.`);
      return;
    }
    case 'assign': {
      const [project, ...accounts] = rest;
      if (!project || !accounts.length) throw new Error('nova assign <project> <account> [<account>…]');
      editConfig(raw => { if (!raw.projects[project]) throw new Error(`no project ${project}`); raw.projects[project].accounts = accounts; });
      console.log(`${project} now runs on ${accounts.join(' + ')}${accounts.length > 1 ? ": each task's expert starts on the one with the most room" : ''}. Restart Nova to apply.`);
      return;
    }
    case 'account': {
      if (rest[0] !== 'add' || !rest[1]) throw new Error('nova account add <name> [label]');
      const name = rest[1];
      const configDir = `~/.nova/accounts/${name}`, folder = expandHome(configDir);
      editConfig(raw => { if (raw.accounts[name]) throw new Error(`account ${name} exists`); raw.accounts[name] = { label: rest.slice(2).join(' ') || name, configDir }; });
      mkdirSync(folder, { recursive: true });
      const { signInReason } = await import('./signin.ts');
      console.log(`Added ${name}. Restart Nova to apply. ${signInReason(folder)}.`);
      return;
    }
    default:
      console.log(USAGE);
  }
}

const pct = (x: number | null | undefined) => (typeof x === 'number' ? `${Math.round(x * 100)}%` : '–');
function flags(args: string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (let i = 0; i < args.length; i++) if (args[i].startsWith('--')) (out[args[i].slice(2)] ??= []).push(args[++i]);
  return out;
}

cli(process.argv.slice(2)).catch(e => { console.error(`nova: ${e.message ?? e}`); process.exit(1); });
