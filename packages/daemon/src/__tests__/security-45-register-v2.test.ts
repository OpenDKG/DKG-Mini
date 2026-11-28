// SPDX-License-Identifier: GPL-3.0-or-later
// #45: the daemon signed register v1, which leaves displayName and email unsigned. It now signs
// v2 (auth worker #208) and falls back to v1 only when the service rejects the v2 signature.

import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DaemonStore } from '../db.js';
import { KeyAuthService, registerSignatureMessage } from '../key-auth.js';
import { LocalSecretVault } from '../vault.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function verify(publicKeyHex: string, message: string, signatureHex: string): boolean {
  const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicKeyHex, 'hex')]);
  const key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  return crypto.verify(null, Buffer.from(message, 'utf8'), key, Buffer.from(signatureHex, 'hex'));
}

/** A worker that accepts `versions`; records what it saw. */
function worker(versions: Array<1 | 2>, seen: Array<{ version: number; ok: boolean }>) {
  const nonces = new Map<string, string>();
  let n = 0;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, string | number>;
    const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.pathname === '/v1/key/challenge') {
      const id = `kch_${++n}`;
      nonces.set(id, crypto.randomBytes(16).toString('hex'));
      return json({ challengeId: id, nonce: nonces.get(id) });
    }
    const nonce = nonces.get(String(body.challengeId))!;
    nonces.delete(String(body.challengeId));
    // An old worker ignores signatureVersion and checks v1.
    const version = (versions.includes(2) && body.signatureVersion === 2 ? 2 : 1) as 1 | 2;
    const msg = registerSignatureMessage(version, {
      challengeId: String(body.challengeId),
      nonce,
      publicKey: String(body.publicKey),
      handle: String(body.handle),
      displayName: typeof body.displayName === 'string' ? body.displayName : null,
      email: typeof body.email === 'string' ? body.email : null,
    });
    const ok = versions.includes(version) && verify(String(body.publicKey), msg, String(body.signature));
    seen.push({ version, ok });
    if (!ok) return json({ error: 'Invalid Ed25519 signature', code: 'INVALID_SIGNATURE' }, 401);
    return json({ registered: true, account: { actorId: 'dkgm_u_00112233445566aa', handle: body.handle, displayName: body.displayName ?? 'x', publicKey: body.publicKey, verified: true } });
  }) as typeof fetch;
}

async function register(versions: Array<1 | 2>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkgm-sec45-'));
  const store = new DaemonStore(dir);
  const seen: Array<{ version: number; ok: boolean }> = [];
  try {
    const svc = new KeyAuthService({ store, vault: new LocalSecretVault(dir), authServiceUrl: 'https://auth.example', fetchFn: worker(versions, seen) });
    const res = await svc.registerAccount({ handle: '@signed', displayName: 'Real Name' });
    return { res, seen };
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('#45 register signature covers displayName and email (v2)', () => {
  it('signs v2 first and a v2 worker accepts it', async () => {
    const { res, seen } = await register([1, 2]);
    expect(res.registered).toBe(true);
    expect(seen).toEqual([{ version: 2, ok: true }]);
  });

  it('falls back to v1 on a fresh challenge for a worker without #208', async () => {
    const { res, seen } = await register([1]);
    expect(res.registered).toBe(true);
    expect(seen).toEqual([{ version: 1, ok: false }, { version: 1, ok: true }]);
  });

  it('the v2 text is the exact format of the worker, with null for unsent fields', () => {
    expect(
      registerSignatureMessage(2, { challengeId: 'c', nonce: 'n', publicKey: 'ab', handle: '@h', displayName: 'D', email: null }),
    ).toBe('opendkg-auth:v2:register:{"challengeId":"c","nonce":"n","publicKey":"ab","handle":"@h","displayName":"D","email":null}');
  });
});
