// Nova's own secrets: the keys of services Nova uses itself (OpenRouter, ElevenLabs, OpenAI) and an API-key account's Anthropic
// key (anthropic.<account>), in secrets.json in its state folder, readable by the owner alone. The owner saves them from
// Settings; they never go in the config, the chat or a page.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { novaHome } from './config.ts';

export const secretsPath = () => join(novaHome(), 'secrets.json');
export function readSecrets(): Record<string, any> {
  try { return JSON.parse(readFileSync(secretsPath(), 'utf8')); } catch { return {}; }
}
export function writeSecrets(s: Record<string, any>) {
  mkdirSync(novaHome(), { recursive: true });
  writeFileSync(secretsPath(), JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
  chmodSync(secretsPath(), 0o600);
}
