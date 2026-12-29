// Makes the README's images in docs/media/, from a real Nova with invented data. No model runs and no agent starts.
//   NOVA_HOME="$(mktemp -d)" NOVA_CONFIG="$(mktemp -d)/nova.config.json" node tools/readme-media/make.mjs [hero] [demo] [stills]
// It needs Google Chrome, or CHROME naming another build of it. With no names it makes all three; --check only asks the
// guard. Only the guard and Node load before the guard answers.
import { refusal, throwaway } from './guard.mjs';

const why = refusal(process.env);
if (why) { console.error(`readme-media: ${why}`); process.exit(1); }
const args = process.argv.slice(2);
if (args.includes('--check')) { console.log('readme-media: NOVA_HOME and NOVA_CONFIG are throwaway ones.'); process.exit(0); }
const IMAGES = ['hero', 'demo', 'stills'], unknown = args.filter(a => !IMAGES.includes(a));
if (unknown.length) { console.error(`readme-media: I don't know ${unknown.join(', ')}. It makes ${IMAGES.join(', ')}.`); process.exit(1); }

// from here nothing of the person's is in reach: no login in the environment, and no ~ but the throwaway one. Nova reads
// the two paths as the guard judged them
const { home, config } = throwaway(process.env);
const keep = { PATH: process.env.PATH, ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}), ...(process.env.CHROME ? { CHROME: process.env.CHROME } : {}) };
for (const k of Object.keys(process.env)) delete process.env[k];
Object.assign(process.env, keep, { HOME: home, NOVA_HOME: home, NOVA_CONFIG: config, NOVA_NO_AGENTS: '1', LANG: 'en_US.UTF-8' });

const { makeImages } = await import('./screens.mjs');
await makeImages({ home, config, only: args.length ? args : IMAGES }).catch(e => { console.error(`readme-media: ${e.message}`); process.exit(1); });
process.exit(0);
