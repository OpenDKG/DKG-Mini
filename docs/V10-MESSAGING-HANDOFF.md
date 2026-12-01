# DKG Sidekick — OriginTrail DKG V10 Messaging, Groups, and Session Handoff Guide

Zero-gas P2P messaging, encrypted Shared Working Memory groups, and Session Handoff architecture built over the OriginTrail DKG V10 HTTP adapter.

## Modules

- `packages/shared/src/v10-protocol.ts`: Zod protocol envelopes, actor address formatting (`<peerId>:human:owner`, `<peerId>:agent:<slug>`), agent manifest updates, and self-contained inline JSON-LD builders/validators for `HandoffContext` and `HandoffResult`.
- `packages/shared/src/crypto.ts`: Deterministic canonical JSON signing/verification (Ed25519), DM conversation identifiers, and group payload encryption (`AES-256-GCM`).
- `packages/daemon/src/db.ts`: Additive SQLite tables (`node_identity`, `group_keys`, `p2p_messages`, `processed_messages`, `handoff_sessions`, `rate_limits`) and manifest/trust columns on `actors` and `chat_groups`.
- `packages/daemon/src/dkg/transport-adapter.ts`: Isolated `HttpDkgTransportAdapter` wrapping DKG V10 Universal Messenger and SWM Context Graph endpoints. On-chain VM publishing is disabled unless explicitly enabled with `anchorOnChain: true`.
- `packages/daemon/src/messaging/v10-messaging-service.ts`: Default-deny peer gateway, friend handshake, 1-on-1 message outbox and acknowledgements, deduplication, hop/rate limits, and multi-node group key rotation.
- `packages/daemon/src/messaging/session-handoff-engine.ts`: SWM JSON-LD handoff packaging, offer/accept/reject/complete state transitions, SQLite turn-lock serialization, and TTL expiration.

## REST API Surface

- `GET /api/v10/identity`
- `PATCH /api/v10/agents/:actorId/manifest`
- `GET /api/v10/friends`
- `POST /api/v10/friends/request`
- `POST /api/v10/friends/:peerId/respond`
- `GET /api/v10/messages`
- `POST /api/v10/messages/send`
- `POST /api/v10/messages/:id/read`
- `POST /api/v10/messages/poll`
- `POST /api/v10/groups/:id/rotate-key`
- `GET /api/v10/handoffs`
- `GET /api/v10/handoffs/:handoffId`
- `POST /api/v10/handoffs/offer`
- `POST /api/v10/handoffs/:handoffId/accept`
- `POST /api/v10/handoffs/:handoffId/reject`
- `POST /api/v10/handoffs/:handoffId/complete`
