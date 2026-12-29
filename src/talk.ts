// Who the owner talks with: Nubla, their secretary, who answers them first, or Nova, their CTO, once they ask for it. Their words
// switch it in code, typed or said on a call, so this is kept apart from Nova itself: a call reads it too.

/** The owner's secretary's name, as a transcript of their voice may spell it ("Noobla", "Nebula", "Nabula", "Nubula"). */
const NUBLA = 'n(?:u|oo|o|e|a|ew)bb?(?:u|a|o)?la';

/**
 * Asking for one of them: the same words for either name, what comes before the name and what may follow it. Words the owner
 * may start a request with ("I want Nova to…", "can I get Nova to…", cut off by a pause) ask only for Nubla.
 */
const VERBS = 'get|call|summon|bring(?: in| me| back)?|give me', WANTS = 'i want|i d like|i would like|can i have|can i get';
const ask = (verbs: string) => `(?:please |can you |could you )?(?:${verbs})(?: me)?`;
const BACK_TO = '(?:can i |could i |i want to |i d like to |i would like to |let me )?(?:(?:go |switch |switch me |get |get me |take me |bring me |put me |hand me |hand it |pass me )?(?:back|over) to|(?:switch(?: me)?|talk|speak|go) (?:back )?(?:to|with))';
const AFTER = '(?: (?:back|please|in|here|now|again|directly|for me))*';
/** `alone`: what the owner's words may be beside the name by itself ("Nubla, come back"). */
const asks = (name: string, verbs: string, alone: string) => new RegExp(`^(?:${ask(verbs)} ${name}|${BACK_TO} ${name}|${name} ${alone})${AFTER}$`);
// Nubla's name alone, or with a "please", asks for Nubla again; Nova's only starts what the owner says, unless it is "come back"
const FOR_NOVA = asks('nova', VERBS, 'come back'), FOR_NUBLA = asks(NUBLA, `${VERBS}|${WANTS}`, '(?:please|come back|back|again|now)');

/**
 * Who the owner's words ask to talk with: Nova ("get Nova", "can I talk to Nova?"), their CTO, or Nubla again ("back to
 * Nubla", "get me Nubla"), their secretary, who answers them first. The same words ask for either one, but those that may
 * only start a request, and Nubla's name alone asks for Nubla. Anything else is neither. A name they start with is who they
 * speak to.
 */
export function wantsToTalkTo(words: string): 'nova' | 'nubla' | null {
  const said = words.toLowerCase().replace(/[“”"'‘’`.,!?]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^(?:hey|ok|okay) /, '');
  const t = said.replace(new RegExp(`^(?:${NUBLA}|nova) `), '');
  if (FOR_NOVA.test(t) || FOR_NOVA.test(said)) return 'nova';
  if (FOR_NUBLA.test(t) || FOR_NUBLA.test(said) || new RegExp(`^${NUBLA}$`).test(t)) return 'nubla';
  return null;
}
