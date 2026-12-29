// Role cards live in roles/*.md: front matter for model, effort and rights, then the
// instructions appended to the agent's system prompt. The owner's model and effort choices from Settings live apart from
// them, in ~/.nova/roles.json, and are laid over the cards as they load, so an update or a rollback keeps them.
import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { novaHome } from './config.ts';

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export interface RoleCard {
  name: string;
  model: string;
  effort?: Effort;
  /** The longest one run may take, in minutes; past it the run stops. */
  maxMinutes?: number;
  writes: boolean;
  canAsk: boolean;
  /**
   * Works as plain Claude Code does: no OS sandbox, none of the rules hook's rules and no turn limit, only the hard
   * stops (it never pushes or merges; src/policy.ts decideFree).
   */
  free: boolean;
  tools: string[];
  description: string;
  instructions: string;
}

/** The owner's choice for one role, from Settings: a model and an effort, or none (the model's default). */
export interface RoleChoice { model: string; effort: Effort | null }

export function parseRole(text: string): RoleCard {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) throw new Error('role card needs front matter');
  const meta: Record<string, string> = {};
  for (const line of m[1].split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  for (const k of ['name', 'model', 'tools', 'description']) if (!meta[k]) throw new Error(`role card is missing ${k}`);
  return {
    name: meta.name,
    model: meta.model,
    effort: (meta.effort || undefined) as Effort | undefined,
    maxMinutes: meta.maxMinutes ? Number(meta.maxMinutes) : undefined,
    writes: meta.writes === 'true',
    canAsk: meta.canAsk === 'true',
    free: meta.free === 'true',
    // `tools: none` is a card with no tools at all
    tools: meta.tools === 'none' ? [] : meta.tools.split(',').map(s => s.trim()).filter(Boolean),
    description: meta.description,
    instructions: m[2].trim(),
  };
}

/** The role cards of the code Nova runs. */
export const ROLES_DIR = new URL('../roles/', import.meta.url).pathname;
/** Where the owner's model and effort choices are kept: ~/.nova/roles.json, apart from any code folder. */
export const roleChoicesPath = (home = novaHome()) => join(home, 'roles.json');

/** Their choices as kept: only a known model and effort count; anything else in the file is passed over. */
export function readRoleChoices(path = roleChoicesPath()): Record<string, RoleChoice> {
  let raw: any;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch { return {}; }
  const out: Record<string, RoleChoice> = {};
  for (const [name, c] of Object.entries<any>(raw && typeof raw === 'object' ? raw : {})) {
    if (!/^[a-z-]+$/.test(name) || !c || !MODELS.includes(c.model)) continue;
    if (c.effort != null && !EFFORTS.includes(c.effort)) continue;
    out[name] = { model: c.model, effort: c.effort ?? null };
  }
  return out;
}

/** Keeps or drops one choice: a choice the same as the card's own is dropped, so the card's later changes reach it. */
export function writeRoleChoice(name: string, choice: RoleChoice, card: RoleCard, path = roleChoicesPath()) {
  let raw: Record<string, unknown> = {};
  try { raw = JSON.parse(readFileSync(path, 'utf8')) ?? {}; } catch { /* none yet */ }
  if (choice.model === card.model && (choice.effort ?? null) === (card.effort ?? null)) delete raw[name];
  else raw[name] = choice;
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

/** The role cards in `dir`, each with the owner's choice of model and effort laid over it. */
export function loadRoles(dir = ROLES_DIR, choices: Record<string, RoleChoice> = readRoleChoices()): Map<string, RoleCard> {
  const roles = new Map<string, RoleCard>();
  for (const f of readdirSync(dir).filter(f => f.endsWith('.md'))) {
    const card = parseRole(readFileSync(join(dir, f), 'utf8'));
    const c = Object.hasOwn(choices, card.name) ? choices[card.name] : null;
    roles.set(card.name, c ? { ...card, model: c.model, effort: c.effort ?? undefined } : card);
  }
  return roles;
}
