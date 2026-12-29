// The owner's sides of work: a day job, a client, a side business, their own. Each project belongs to one context (its
// `context` in the config), which labels its lines and cards and scopes the ways of working Nova keeps. A context has
// its own work hours: while they last, or while the owner has switched Focus on for it, the other contexts' routine news
// waits for the owner's next brief, and decisions and failures still reach them at once. With no contexts set, nothing changes,
// and with the brief paused nothing is held, since no brief is coming.
import type { Config } from './config.ts';
import type { Harness } from './harness.ts';

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
/** The owner's Focus switch: a context's key (on, whatever the hours), 'off' (nothing held), or unset (follow the hours). */
export const FOCUS_KEY = 'focus';
/** The chat lines held from the owner's phone during Focus, for the next brief. */
const HELD_KEY = 'focus-held';

export type Hours = NonNullable<Config['contexts'][string]['hours']>;
export interface Focus { context: string; label: string; why: 'hours' | 'switch' }

/** The context a project belongs to, or null. */
export const contextOf = (cfg: Config, project: string | null | undefined): string | null => (project ? cfg.projects[project]?.context ?? null : null);
/** A context's name as the owner reads it. */
export const contextLabel = (cfg: Config, key: string) => cfg.contexts[key]?.label ?? key;

/** Whether a context's hours cover an instant, on their own clock. Hours past midnight belong to the day they started. */
export function inHours(hours: Hours, at: number): boolean {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: hours.tz, weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' })
    .formatToParts(new Date(at)).map(x => [x.type, x.value]));
  const day = DAYS.indexOf(p.weekday.toLowerCase().slice(0, 3) as typeof DAYS[number]), m = Number(p.hour) * 60 + Number(p.minute);
  const min = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const s = min(hours.start), e = min(hours.end);
  if (s === e) return false;
  if (s < e) return hours.days.includes(DAYS[day]) && m >= s && m < e;
  return (hours.days.includes(DAYS[day]) && m >= s) || (hours.days.includes(DAYS[(day + 6) % 7]) && m < e);
}

/** The context the owner is focused on now: the one they switched Focus on for, else the one whose hours cover now. */
export function focusNow(h: Harness, at = Date.now()): Focus | null {
  const set = h.store.getKv(FOCUS_KEY);
  if (set === 'off') return null;
  if (set && h.cfg.contexts[set]) return { context: set, label: contextLabel(h.cfg, set), why: 'switch' };
  for (const [key, c] of Object.entries(h.cfg.contexts)) if (c.hours && inHours(c.hours, at)) return { context: key, label: c.label, why: 'hours' };
  return null;
}

/** The Focus that holds news about a project: the owner is focused on another context. A project with no context is never held, and nothing is while the brief is paused. */
export function heldBy(h: Harness, project: string | null | undefined, at = Date.now()): Focus | null {
  if (h.automations.briefPaused()) return null;
  const f = focusNow(h, at), c = contextOf(h.cfg, project);
  return f && c && c !== f.context ? f : null;
}

/** Notes a chat line held from the owner's phone, for the next brief; what is older than three days is let go. */
export function noteHeld(h: Harness, chatId: number, focus: Focus, at = Date.now()) {
  const kept = held(h).filter(x => x.at > at - 3 * 86400_000);
  h.store.setKv(HELD_KEY, JSON.stringify([...kept, { id: chatId, at, focus: focus.label }]));
}
/** The chat lines held since an instant, oldest first. */
export const held = (h: Harness, since = 0): { id: number; at: number; focus: string }[] => {
  try { return (JSON.parse(h.store.getKv(HELD_KEY) ?? '[]') as { id: number; at: number; focus: string }[]).filter(x => x.at > since); } catch { return []; }
};
