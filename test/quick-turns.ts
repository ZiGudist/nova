// Stand-ins for Nova's model written before quick turns act in the turn Owner's line starts. A line of his now gets a
// quick turn first, which may not act: deepOnly has each quick turn hand his message over at once and say nothing, so
// the stand-in runs as the full turn that takes it.
import type { RunOutcome, RunSpec } from '../src/runtime.ts';

export function deepOnly(stub: (spec: RunSpec) => Promise<RunOutcome>): (spec: RunSpec) => Promise<RunOutcome> {
  return async spec => {
    if (spec.effort !== 'low') return stub(spec);
    await spec.tools!.find(t => t.name === 'hand_over')!.handler({ note: 'it needs a full turn' }, {});
    return { sessionId: spec.resume ?? 's', text: 'SILENT', structured: null, isError: false, usageLimited: false, costUsd: 0 };
  };
}
