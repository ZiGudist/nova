// What is left of "Apply to Nova". It read a newsletter card, an edition, pasted text or a link for ideas for Nova itself,
// and the owner's Pick made an idea a waiting objective. It is gone; the newsletter itself stays (src/automations.ts).
// Its rows stay too (news_applies, news_ideas: the database only gains tables), and an objective made from one of its
// ideas keeps how it was treated. Its title and text are outside text, drawn as words (inert). If the idea touched
// safety, the objective starts only on the owner's Start or "go N", and its lead or expert reads it as outside text
// (src/objectives.ts, src/nova.ts, src/tools.ts). No code makes such an objective any more: this serves the old ones.
import type { Harness } from './harness.ts';

/** The areas of safety an idea could be flagged for, by key, as the owner reads them. */
export const AREA_LABELS: Record<string, string> = {
  rules: 'the rules', sandbox: 'the sandbox', approvals: 'approvals', 'start-gate': 'starting work', logins: 'logins', secrets: 'secrets',
  'merge-push': 'merging and pushing', prompts: 'prompts and outside text', 'skills-settings': 'skills and settings',
};

/**
 * Outside text made inert for Nova's own markdown (its chat lines, a lead's mail, an objective's goal): markdown link
 * and image brackets and angle brackets are backslash-escaped, and "https://" loses its "//" run as "https\://" wherever
 * it sits, glued to a word too ("docs_https://", which rich() would link), so no renderer draws a link, an image or HTML
 * from it. The words stay readable. Apply it once, where the text is composed.
 */
export const inert = (t: string) => t.replace(/\\(?=[!-/:-@[-`{-~])/g, '\\\\').replace(/[[\]<>]/g, ch => `\\${ch}`).replace(/(https?|ftp):\/\//gi, '$1\\://');

export class NewsIdeas {
  private h: Harness;
  constructor(h: Harness) { this.h = h; }

  /**
   * The idea an objective was made from, or null: its id, its apply's, and the areas of safety it was flagged for, by
   * key and in words. Flags that can't be read count as touching safety, so such an objective still waits to be named.
   */
  forObjective(objectiveId: number): { idea_id: number; apply_id: number; flags: string[]; labels: string[] } | null {
    const i = this.h.store.get<{ id: number; apply_id: number; flags: string }>('SELECT id, apply_id, flags FROM news_ideas WHERE objective_id = ? ORDER BY id LIMIT 1', objectiveId);
    if (!i) return null;
    let list: unknown = null;
    try { list = JSON.parse(i.flags); } catch { /* read as unknown below */ }
    const flags = Array.isArray(list) ? [...new Set(list.map(f => f?.area).filter((a): a is string => typeof a === 'string' && a !== ''))] : ['unknown'];
    return { idea_id: i.id, apply_id: i.apply_id, flags, labels: flags.map(f => AREA_LABELS[f] ?? (f === 'unknown' ? 'areas Nova could not read' : f)) };
  }
}
