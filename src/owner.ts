// The person Nova works for, as the code names them: what Nova and its agents call them, and their time zone.
// Both come from the live config (`owner`, `timeZone`). The harness hands over its config object once; a Settings save
// changes that same object in place, so a new name or zone applies at once, with no restart.
import { STE100 } from './ste.ts';

/** The name Nova and its agents use while the config names no one. */
export const DEFAULT_OWNER = 'Owner';

let live: { owner?: string; timeZone?: string } = {};

/** Points the owner's name and time zone at a config object: the Harness does, with its own. */
export function useConfig(cfg: { owner?: string; timeZone?: string }) { live = cfg; }

/** What Nova and its agents call the owner: the config's `owner`, or "Owner" while it names no one. */
export const ownerName = () => live.owner?.trim() || DEFAULT_OWNER;

/** This Mac's time zone, an IANA name like "Africa/Nairobi". */
export const systemZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

/** The owner's time zone: the config's `timeZone`, else this Mac's. Briefs, automations and the git watchers' days follow it. */
export const ownerZone = () => live.timeZone || systemZone();

/** A time zone's city, for prose: "Africa/Nairobi" reads "Nairobi", "America/New_York" "New York", "UTC" "UTC". */
export const zoneCity = (tz = ownerZone()) => tz.split('/').pop()!.replace(/_/g, ' ');

/** A role card's words with the owner filled in: {{ste}} is how Nova writes to them (src/ste.ts), {{owner}} their name, {{city}} their time zone's city. */
export const fillOwner = (text: string) => text.replaceAll('{{ste}}', STE100).replaceAll('{{owner}}', ownerName()).replaceAll('{{city}}', zoneCity());
