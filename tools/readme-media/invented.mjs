// What the README's images show: an invented person, accounts and projects, in a throwaway home. Nova's own samples
// (test/ uses the same names), none of it anyone's. The real `claude` program must never run here, because HOME doesn't
// hide the login keychain from it: the config names a stand-in, which answers only what the accounts page asks.
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const OWNER = 'Sam', ZONE = 'Europe/Athens', EMAIL = 'sam@example.com';

const STUB = `#!/bin/sh
# Stands in for the claude program while the README's images are made. It answers "auth status", and nothing else runs.
if [ "$#" -eq 2 ] && [ "$1" = auth ] && [ "$2" = status ]; then
  echo '{"loggedIn":true,"email":"${EMAIL}","authMethod":"claude.ai"}'
  exit 0
fi
exit 1
`;

export function writeStub(folder) {
  const file = join(folder, 'claude');
  writeFileSync(file, STUB);
  chmodSync(file, 0o755);
  return file;
}

/** The config a real Nova starts from: `projects` by key, each with its label, repository and folder. */
export const inventedConfig = ({ port, stub, projects }) => ({
  owner: OWNER, timeZone: ZONE, claudePath: stub, port, novaAccount: 'orbit-b',
  accounts: { 'orbit-a': { label: 'Orbit A', auth: 'apiKey' }, 'orbit-b': { label: 'Orbit B' } },
  projects: Object.fromEntries(Object.entries(projects).map(([key, p]) => [key, { label: p.label, path: p.path, repo: p.repo, base: 'main', accounts: ['orbit-a', 'orbit-b'], requiredChecks: [{ cwd: '.', command: 'npm test' }] }])),
});
