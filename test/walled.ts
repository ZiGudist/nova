// A walled role card for tests of the rules hook and the OS sandbox. The roles that did the work behind walls (the
// builder, the tester and the reviewer) are gone, the git watcher, the errand and the look-up with them, and the expert
// is free; but the rules still judge every walled role (Nova itself, the scout), so their tests build one: the expert's
// card with its walls back, or a read-only watcher's as it was.
import type { RoleCard } from '../src/roles.ts';

/**
 * A walled card named `name`, with the rights its role's card had: the builder, tester and reviewer write (only a
 * reviewer couldn't ask); the watcher only read, in its shell too, and couldn't ask.
 */
export function walled(h: { role(name: string): RoleCard }, name: 'builder' | 'tester' | 'reviewer' | 'watcher' = 'builder', o: Partial<RoleCard> = {}): RoleCard {
  const watcher = name === 'watcher';
  return {
    ...h.role('expert'), name, free: false, writes: !watcher, canAsk: name !== 'reviewer' && !watcher, maxMinutes: watcher ? 20 : 90,
    ...(watcher ? { tools: ['Read', 'Grep', 'Glob', 'Bash', 'WebFetch', 'TodoWrite'], description: "Watched one project's pull requests. Read-only." } : {}),
    ...o,
  };
}
