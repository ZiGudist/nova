// Starts Nova: the harness, Nova itself, the watch over pull requests and the dashboard server.
import type { Server } from 'node:http';
import { defaultConfigPath, loadConfig } from './config.ts';
import { Harness } from './harness.ts';
import { Nova } from './nova.ts';
import { startServer } from './server.ts';
import { Phones, startPhoneServer } from './phone.ts';
import { Push } from './push.ts';
import { stopAll } from './shell.ts';
import { Settings } from './settings.ts';
import { Terminals } from './terminal.ts';
import { Watch } from './watch.ts';
import { stopTools } from './releases.ts';
import { SelfUpdate } from './selfupdate.ts';

/** Waits for the dashboard's port. One that is taken ends the start with one line, before anything runs. */
function listening(server: Server, port: number) {
  return new Promise<void>((resolve, reject) => {
    const failed = (e: NodeJS.ErrnoException) => reject(new Error(e.code === 'EADDRINUSE' ? `Nova can't start: port ${port} is in use. It may be running already: try ./bin/nova status. To use another port, change "port" in ${defaultConfigPath()}.` : `Nova can't start: ${e.message}`));
    server.once('error', failed);
    server.once('listening', () => { server.off('error', failed); resolve(); });
  });
}

export async function main() {
  const cfg = loadConfig();
  // a new release's trial start (src/releases.ts trialStart): everything is built and the dashboard answers, but no
  // loop, poller, automation, sign-in check, usage refresh, phone listener or agent starts
  const trial = process.env.NOVA_TRIAL === '1';
  const h = new Harness(cfg);
  const nova = new Nova(h);
  // the watch over pull requests listens for each read of GitHub, so it starts before the harness reads anything
  new Watch(h);
  // and so does Nova's own update: a merge into its own main can bring a new release
  const self = new SelfUpdate(h);
  const settings = new Settings(h);
  const terms = new Terminals(cfg);
  // what a restart would stop besides agents and a live call, which SelfUpdate sees itself: Nova's turn, and a command
  // the owner is running in a terminal
  self.atWork = () => [
    ...(nova.thinking ? ['Nova is working on a reply'] : []),
    ...terms.busy().map(t => `${t} is still running`),
  ];
  const phones = new Phones(h.store);
  const server = startServer(h, nova, settings, cfg.port, terms, phones, self);
  await listening(server, cfg.port);
  if (trial) {
    console.log(`Nova's trial start answers on http://127.0.0.1:${cfg.port} (state in ${h.home})`);
    const stop = () => { server.close(); process.exit(0); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }
  // the owner's phones get a listener of their own, only when the config asks for one; `tailscale serve` publishes it. It
  // serves the control center, through the same API as the Mac's, but for what stays on the Mac
  const phoneServer = cfg.phone ? startPhoneServer(h, nova, phones, cfg.phone.port, { settings, self }) : null;
  if (cfg.phone) { phones.push = new Push(h); phones.push.watch(); }
  h.start();
  // what the Mac app did after a switch, or what came in once a fresh one held, and the first reading of GitHub
  self.afterStart();

  const refreshUsage = async () => {
    for (const a of Object.keys(cfg.accounts)) await settings.look(a);
  };
  void refreshUsage();
  const usageTimer = setInterval(refreshUsage, 5 * 60_000);


  h.store.event('started', `Nova is up on http://127.0.0.1:${cfg.port}`);
  console.log(`Nova is up: http://127.0.0.1:${cfg.port}  (state in ${h.home})`);
  console.log('Leave this running. To open the dashboard, run ./bin/nova open in another terminal, in Nova\'s folder.');
  if (cfg.phone) console.log(`Phones: http://127.0.0.1:${cfg.phone.port}, published to your tailnet by: tailscale serve --bg ${cfg.phone.port}`);

  const shutdown = () => {
    clearInterval(usageTimer);
    self.stop();
    h.stop();
    stopAll();
    // a build or trial start under way stops with Nova; its folders are tidied at the next start
    stopTools();
    terms.stopAll();
    server.close();
    phoneServer?.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (import.meta.url === `file://${process.argv[1]}`) void main().catch(e => { console.error(`nova: ${e.message ?? e}`); process.exit(1); });
