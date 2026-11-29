// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { connectHarness, detectHarnesses, disconnectHarness } from '../harnesses.js';

describe('ToS-safe AI harness 1-click connect and disconnect', () => {
  it('merges dkg-mini into opencode.json, preserves sibling servers + creates backup, and disconnects cleanly', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dkg-harness-'));
    try {
      const cfgDir = join(home, '.config', 'opencode');
      const cfgPath = join(cfgDir, 'opencode.json');
      mkdirSync(cfgDir, { recursive: true });
      writeFileSync(
        cfgPath,
        JSON.stringify({ model: 'deepseek-chat', mcp: { existing: { type: 'remote', url: 'http://127.0.0.1:9999' } } }, null, 2),
        'utf8',
      );

      const before = await detectHarnesses({
        homeDir: home,
        baseUrl: 'http://127.0.0.1:43110',
        bearerToken: 'tok_local_123',
        commandExistsFn: () => false,
        fetchFn: (async () => new Response('down', { status: 503 })) as unknown as typeof fetch,
      });
      const ocBefore = before.harnesses.find((h) => h.id === 'opencode');
      expect(ocBefore?.canAutoConnect).toBe(true);
      expect(ocBefore?.connected).toBe(false);

      const res = await connectHarness('opencode', {
        homeDir: home,
        baseUrl: 'http://127.0.0.1:43110',
        bearerToken: 'tok_local_123',
        commandExistsFn: () => false,
        fetchFn: (async () => new Response('down', { status: 503 })) as unknown as typeof fetch,
      });
      expect(res.ok).toBe(true);
      expect(res.connected).toBe(true);
      expect(existsSync(`${cfgPath}.dkg-mini.bak`)).toBe(true);

      const parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) as {
        model: string;
        mcp: Record<string, unknown>;
      };
      expect(parsed.model).toBe('deepseek-chat');
      expect(parsed.mcp.existing).toBeTruthy();
      expect(parsed.mcp['dkg-mini']).toMatchObject({
        type: 'remote',
        url: 'http://127.0.0.1:43110/mcp',
        enabled: true,
      });

      const afterConnect = await detectHarnesses({
        homeDir: home,
        baseUrl: 'http://127.0.0.1:43110',
        commandExistsFn: () => false,
        fetchFn: (async () => new Response('down', { status: 503 })) as unknown as typeof fetch,
      });
      expect(afterConnect.harnesses.find((h) => h.id === 'opencode')?.connected).toBe(true);

      const disc = await disconnectHarness('opencode', {
        homeDir: home,
        baseUrl: 'http://127.0.0.1:43110',
        commandExistsFn: () => false,
        fetchFn: (async () => new Response('down', { status: 503 })) as unknown as typeof fetch,
      });
      expect(disc.connected).toBe(false);
      const parsedAfter = JSON.parse(readFileSync(cfgPath, 'utf8')) as { mcp: Record<string, unknown> };
      expect(parsedAfter.mcp.existing).toBeTruthy();
      expect(parsedAfter.mcp['dkg-mini']).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('refuses malformed JSON without clobbering user config and rejects manual-only harnesses', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dkg-harness-bad-'));
    try {
      const cfgDir = join(home, '.gemini', 'antigravity');
      mkdirSync(cfgDir, { recursive: true });
      writeFileSync(join(cfgDir, 'mcp_config.json'), '{ invalid json', 'utf8');

      await expect(
        connectHarness('antigravity', {
          homeDir: home,
          commandExistsFn: () => false,
          fetchFn: (async () => new Response('down', { status: 503 })) as unknown as typeof fetch,
        }),
      ).rejects.toThrow(/not valid JSON/);

      await expect(
        connectHarness('codex', {
          homeDir: home,
          commandExistsFn: () => false,
          fetchFn: (async () => new Response('down', { status: 503 })) as unknown as typeof fetch,
        }),
      ).rejects.toThrow(/manual configuration/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
