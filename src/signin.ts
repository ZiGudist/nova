// How a person signs a Claude account in: with the unmodified `claude` program, in their own terminal app, outside Nova,
// through Anthropic's own flow (https://code.claude.com/docs/en/legal-and-compliance). Nova starts no sign-in and handles
// no login token, and test/no-claude-signin.test.ts fails if that changes. These are the only words for it: an account's
// reason for taking no work, the nova command and, through /api/state, every page say them from here.
import { q } from './shell.ts';

/** A folder as one word of a shell command: quoted only when it has to be, so it reads as a person would type it. */
const shellWord = (folder: string) => (/^[\w/.,:@%+-]+$/.test(folder) ? folder : q(folder));

/** What the person runs: Claude with the account's login folder, or plain `claude` for an account with none of its own. */
export const signInCommand = (configDir?: string) => (configDir ? `CLAUDE_CONFIG_DIR=${shellWord(configDir)} claude` : 'claude');

const steps = (configDir?: string) => `Open your own terminal app, outside Nova, and run \`${signInCommand(configDir)}\`. Sign in there, then press Check sign-in`;

/** The plain words, with that command in backticks, for a page, where a Check sign-in button is near. */
export const signInWords = (configDir?: string) => `${steps(configDir)}.`;

/** The words where no button is near, so they say where it is. With no full stop, as every reason of Accounts.blocked has none. */
export const signInReason = (configDir?: string) => `${steps(configDir)} in Nova's Settings, under Projects & accounts`;

/** What a person does when the Claude program can't be started: no sign-in helps until it can. */
export const noProgramWords = (claudePath?: string) => `Nova can't run the Claude program (${claudePath ?? 'claude'}). Install Claude Code, or set its path in Settings, under General, Advanced.`;

/** The command and the words, as /api/state gives each account to the pages. */
export const signInOf = (configDir?: string) => ({ command: signInCommand(configDir), words: signInWords(configDir) });
