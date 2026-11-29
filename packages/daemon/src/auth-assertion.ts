// SPDX-License-Identifier: GPL-3.0-or-later
import { encodeInviteCard, type ActorIdentity } from '@dkg-mini/shared';
import { signInviteCard, verifyLoginAssertion } from '@dkg-mini/shared/crypto';
import type { DaemonStore } from './db.js';

export const AUTH_LOGIN_ASSERTION_SETTING = 'auth_login_assertion';
export const AUTH_PUBLIC_KEY_ENV = 'OPENDKG_AUTH_PUBLIC_KEY';

export async function resolveAuthVerificationKey(
  authServiceUrl: string | undefined,
  fetchFn: typeof fetch,
): Promise<string | null> {
  const fromEnv = globalThis.process?.env?.[AUTH_PUBLIC_KEY_ENV]?.trim();
  if (fromEnv) return fromEnv;

  const base = authServiceUrl?.trim().replace(/\/+$/, '');
  if (!base) return null;

  for (const endpoint of ['/.well-known/auth-public-key', '/v1/auth-key']) {
    try {
      const res = await fetchFn(`${base}${endpoint}`);
      if (!res.ok) continue;
      const body = (await res.json()) as { publicKey?: unknown; publicKeyBase64Url?: unknown };
      if (typeof body.publicKey === 'string' && body.publicKey.trim()) {
        return body.publicKey.trim();
      }
      if (typeof body.publicKeyBase64Url === 'string' && body.publicKeyBase64Url.trim()) {
        return body.publicKeyBase64Url.trim();
      }
    } catch {
      // Try next discovery endpoint.
    }
  }
  return null;
}

export async function verifyAndStoreRemoteAssertion(input: {
  store: DaemonStore;
  authServiceUrl: string | undefined;
  fetchFn: typeof fetch;
  loginAssertion?: string;
  expectedActorId: string;
  expectedHandle: string;
  expectedPublicKeyHex?: string;
}): Promise<{ ok: true } | { ok: false; code: 'AUTH_KEY_UNAVAILABLE' | 'INVALID_LOGIN_ASSERTION'; message: string }> {
  if (!input.loginAssertion) {
    input.store.setSetting(AUTH_LOGIN_ASSERTION_SETTING, '');
    return { ok: true };
  }

  const authKey = await resolveAuthVerificationKey(input.authServiceUrl, input.fetchFn);
  if (!authKey) {
    return {
      ok: false,
      code: 'AUTH_KEY_UNAVAILABLE',
      message: 'Auth service returned a loginAssertion but no verification key was available',
    };
  }

  const verified = verifyLoginAssertion(input.loginAssertion, authKey, {
    expectedActorId: input.expectedActorId,
    expectedHandle: input.expectedHandle,
    ...(input.expectedPublicKeyHex ? { expectedPublicKeyHex: input.expectedPublicKeyHex } : {}),
  });
  if (!verified.valid) {
    return {
      ok: false,
      code: 'INVALID_LOGIN_ASSERTION',
      message: verified.reason,
    };
  }

  input.store.setSetting(AUTH_LOGIN_ASSERTION_SETTING, input.loginAssertion);
  return { ok: true };
}

export function buildSignedInviteCard(
  store: DaemonStore,
  actor: ActorIdentity,
  opts?: { loginAssertion?: string },
): string {
  const self = store.getSelfIdentity();
  const isLocalActor =
    actor.actorId === self.actorId ||
    actor.trustLevel === 'self' ||
    Boolean(actor.ownerActorId && actor.ownerActorId === self.actorId);

  if (!isLocalActor) {
    return encodeInviteCard(actor);
  }

  const assertionRaw =
    opts?.loginAssertion !== undefined
      ? opts.loginAssertion
      : actor.actorId === self.actorId
        ? store.getSetting(AUTH_LOGIN_ASSERTION_SETTING)
        : undefined;
  const loginAssertion = assertionRaw?.trim() ? assertionRaw.trim() : undefined;

  try {
    const swmKey = store.getActorSwmSigningKey(actor.actorId);
    if (actor.swmPublicKey && actor.swmPublicKey !== swmKey.publicKeyB64) {
      throw new Error('Actor SWM public key mismatch');
    }
    return signInviteCard(
      { ...actor, swmPublicKey: swmKey.publicKeyB64 },
      swmKey.privateKeyPkcs8B64,
      loginAssertion ? { loginAssertion } : undefined,
    );
  } catch {
    // Do not attach login assertions onto unsigned fallback invite cards.
    return encodeInviteCard(actor);
  }
}

export function verifyInviteCardAssertionIfPinned(payload: {
  actorId: string;
  handle: string;
  loginAssertion?: string;
}): void {
  if (!payload.loginAssertion) return;
  const pinnedKey = globalThis.process?.env?.[AUTH_PUBLIC_KEY_ENV]?.trim();
  if (!pinnedKey) return;
  const check = verifyLoginAssertion(payload.loginAssertion, pinnedKey, {
    expectedActorId: payload.actorId,
    expectedHandle: payload.handle,
  });
  if (!check.valid) {
    throw new Error(check.reason);
  }
}
