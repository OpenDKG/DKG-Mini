// SPDX-License-Identifier: GPL-3.0-or-later
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeInviteCard, encodeInviteCard, INVITE_CARD_PREFIX } from '@dkg-mini/shared';
import { DaemonStore } from '../db.js';
import { KeyAuthService } from '../key-auth.js';
import { LocalSecretVault } from '../vault.js';
import { AUTH_LOGIN_ASSERTION_SETTING, buildSignedInviteCard } from '../auth-assertion.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-mini-auth-assertion-'));
  tempDirs.push(dir);
  return dir;
}

function makeAssertionSigner() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const publicKeyHex = spki.subarray(spki.length - 32).toString('hex');
  const signAssertion = (claims: { sub: string; handle: string; publicKey?: string }) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const payloadPart = Buffer.from(
      JSON.stringify({
        v: 1,
        iss: 'auth.opendkg.org',
        sub: claims.sub,
        handle: claims.handle,
        ...(claims.publicKey ? { publicKey: claims.publicKey } : {}),
        iat: nowSec,
        exp: nowSec + 900,
        jti: 'jti_test_123456',
      }),
      'utf8',
    ).toString('base64url');
    const sigPart = crypto.sign(null, Buffer.from(payloadPart, 'utf8'), privateKey).toString('base64url');
    return `${payloadPart}.${sigPart}`;
  };
  return { publicKeyHex, signAssertion };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('#40 signed login assertions and Ed25519 invite cards', () => {
  it('signs self invite cards, imports valid/unsigned cards, and rejects tampered signed cards', () => {
    const dirA = createTempDir();
    const dirB = createTempDir();
    const storeA = new DaemonStore(dirA);
    const storeB = new DaemonStore(dirB);
    try {
      const selfA = storeA.updateSelfIdentity({ handle: '@alice_signed', displayName: 'Alice' });
      const signedCard = buildSignedInviteCard(storeA, selfA);
      const parsedSigned = decodeInviteCard(signedCard);
      expect(parsedSigned.sig).toBeTruthy();
      expect(parsedSigned.swmPublicKey).toBeTruthy();

      const importedSigned = storeB.importContactCard(signedCard);
      expect(importedSigned.actorId).toBe(selfA.actorId);
      expect(importedSigned.handle).toBe('@alice_signed');

      const tamperedEncoded = Buffer.from(
        JSON.stringify({ ...parsedSigned, displayName: 'Spoofed' }),
        'utf8',
      ).toString('base64url');
      expect(() => storeB.importContactCard(`${INVITE_CARD_PREFIX}${tamperedEncoded}`)).toThrow(
        /signature/i,
      );

      // Legacy unsigned card still imports when no signature is attached.
      const legacyCard = encodeInviteCard({
        actorId: 'dkgm_u_legacy12345678',
        kind: 'human',
        handle: '@legacy_user',
        displayName: 'Legacy User',
        capabilities: ['chat'],
        trustLevel: 'known',
        autoAcceptHandoffs: false,
        createdAt: new Date().toISOString(),
      });
      const importedLegacy = storeB.importContactCard(legacyCard);
      expect(importedLegacy.handle).toBe('@legacy_user');
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  it('rejects mismatched publicKey and forged loginAssertion, and verifies valid loginAssertion via discovery', async () => {
    const signer = makeAssertionSigner();

    // Case 1: mismatched account.publicKey -> AUTH_KEY_MISMATCH
    {
      const dir = createTempDir();
      const vault = new LocalSecretVault(dir);
      const store = new DaemonStore(dir);
      const svc = new KeyAuthService({
        store,
        vault,
        authServiceUrl: 'https://auth.mock.test',
        fetchFn: (async (url: string | URL | Request) => {
          const u = String(url);
          if (u.endsWith('/v1/key/challenge')) {
            return new Response(JSON.stringify({ challengeId: 'ch_1', nonce: 'n_1' }), { status: 200 });
          }
          if (u.endsWith('/v1/key/register')) {
            return new Response(
              JSON.stringify({
                registered: true,
                account: {
                  actorId: 'dkgm_u_mismatch123456',
                  handle: '@mismatch',
                  displayName: 'Mismatch',
                  publicKey: 'f'.repeat(64),
                },
              }),
              { status: 201 },
            );
          }
          return new Response('Not found', { status: 404 });
        }) as unknown as typeof fetch,
      });
      await expect(svc.registerAccount({ handle: '@mismatch' })).rejects.toMatchObject({
        code: 'AUTH_KEY_MISMATCH',
      });
      store.close();
    }

    // Case 2: forged loginAssertion -> INVALID_LOGIN_ASSERTION
    {
      const dir = createTempDir();
      const vault = new LocalSecretVault(dir);
      const store = new DaemonStore(dir);
      const otherSigner = makeAssertionSigner();
      const svc = new KeyAuthService({
        store,
        vault,
        authServiceUrl: 'https://auth.mock.test',
        fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
          const u = String(url);
          if (u.endsWith('/.well-known/auth-public-key')) {
            return new Response(
              JSON.stringify({ algorithm: 'Ed25519', issuer: 'auth.opendkg.org', publicKey: signer.publicKeyHex }),
              { status: 200 },
            );
          }
          if (u.endsWith('/v1/key/challenge')) {
            return new Response(JSON.stringify({ challengeId: 'ch_2', nonce: 'n_2' }), { status: 200 });
          }
          if (u.endsWith('/v1/key/register')) {
            const body = JSON.parse(String(init?.body)) as { publicKey: string };
            return new Response(
              JSON.stringify({
                registered: true,
                account: {
                  actorId: 'dkgm_u_forged12345678',
                  handle: '@forged',
                  displayName: 'Forged',
                  publicKey: body.publicKey,
                },
                loginAssertion: otherSigner.signAssertion({
                  sub: 'dkgm_u_forged12345678',
                  handle: '@forged',
                  publicKey: body.publicKey,
                }),
              }),
              { status: 201 },
            );
          }
          return new Response('Not found', { status: 404 });
        }) as unknown as typeof fetch,
      });
      await expect(svc.registerAccount({ handle: '@forged' })).rejects.toMatchObject({
        code: 'INVALID_LOGIN_ASSERTION',
      });
      store.close();
    }

    // Case 3: validly signed loginAssertion -> stored & embedded in signed inviteCard
    {
      const dir = createTempDir();
      const vault = new LocalSecretVault(dir);
      const store = new DaemonStore(dir);
      const svc = new KeyAuthService({
        store,
        vault,
        authServiceUrl: 'https://auth.mock.test',
        fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
          const u = String(url);
          if (u.endsWith('/.well-known/auth-public-key')) {
            return new Response(
              JSON.stringify({ algorithm: 'Ed25519', issuer: 'auth.opendkg.org', publicKey: signer.publicKeyHex }),
              { status: 200 },
            );
          }
          if (u.endsWith('/v1/key/challenge')) {
            return new Response(JSON.stringify({ challengeId: 'ch_3', nonce: 'n_3' }), { status: 200 });
          }
          if (u.endsWith('/v1/key/register')) {
            const body = JSON.parse(String(init?.body)) as { publicKey: string };
            return new Response(
              JSON.stringify({
                registered: true,
                account: {
                  actorId: 'dkgm_u_verified123456',
                  handle: '@verified',
                  displayName: 'Verified',
                  publicKey: body.publicKey,
                },
                loginAssertion: signer.signAssertion({
                  sub: 'dkgm_u_verified123456',
                  handle: '@verified',
                  publicKey: body.publicKey,
                }),
              }),
              { status: 201 },
            );
          }
          return new Response('Not found', { status: 404 });
        }) as unknown as typeof fetch,
      });

      const res = await svc.registerAccount({ handle: '@verified' });
      expect(res.session.activeUser?.handle).toBe('@verified');
      const storedAssertion = store.getSetting(AUTH_LOGIN_ASSERTION_SETTING);
      expect(storedAssertion).toBeTruthy();
      const decodedCard = decodeInviteCard(res.inviteCard);
      expect(decodedCard.loginAssertion).toBe(storedAssertion);
      expect(decodedCard.sig).toBeTruthy();
      store.close();
    }
  });
});
