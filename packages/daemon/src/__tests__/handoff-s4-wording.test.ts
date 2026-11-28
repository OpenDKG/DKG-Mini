// SPDX-License-Identifier: GPL-3.0-or-later
// Review S4: the working folder is where the agent starts, not a boundary for approved commands.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HANDOFF_PROTECTION_LAYERS } from '../sandbox.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const OVERCLAIMS = [/inside its working folder/i, /inside that folder\./i, /refuse every file outside/i];
const HONEST = /can reach anything your (user )?account can/i;

describe('review S4: no containment overclaim', () => {
  it('the workspace layer says an approved command can reach anything the account can', () => {
    const layer = HANDOFF_PROTECTION_LAYERS.find((l) => l.id === 'workspace')!;
    expect(layer.guarantee).toMatch(HONEST);
    for (const re of OVERCLAIMS) expect(layer.guarantee).not.toMatch(re);
  });

  it.each(['README.md', 'docs/PROTOCOL.md', 'packages/ui/src/components/workspace/SettingsModal.tsx'])(
    '%s does not claim the agent stays inside its folder',
    (rel) => {
      const text = read(rel);
      for (const re of OVERCLAIMS) expect(text).not.toMatch(re);
      expect(text).toMatch(/can reach anything (your|the) (user )?account can/i);
    },
  );
});
