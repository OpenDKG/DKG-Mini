// SPDX-License-Identifier: GPL-3.0-or-later
//
// RDF helpers for the OriginTrail DKG V10 knowledge-asset routes. The node's write contract
// (`@origintrail-official/dkg` 10.1.x, `knowledge-asset-write-contract.js`) accepts quads as
// `{ subject, predicate, object, graph }` strings: subject an absolute IRI or blank node, predicate
// an absolute IRI, object a quoted N-Triples literal, IRI or blank node, graph "" (default graph).
import type { WorkspaceItem } from '@dkg-mini/shared';

export interface DkgQuad {
  subject: string;
  predicate: string;
  object: string;
  graph: string;
}

const SCHEMA = 'https://schema.org/';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
/** DKG Mini's own vocabulary for fields schema.org has no exact term for. */
export const DKGM_VOCAB = 'urn:dkg-mini:vocab#';
/** Predicates of an SWM packet asset. The envelope is opaque base64url; see docs/PROTOCOL.md §5. */
export const SWM_PREDICATES = {
  envelope: 'urn:dkg-mini:swm#envelope',
  packetId: 'urn:dkg-mini:swm#packetId',
  sentAt: 'urn:dkg-mini:swm#sentAt',
  format: 'urn:dkg-mini:swm#format',
} as const;
export const SWM_PACKET_FORMAT_V2 = 'dkg-mini-swm/2';

/** Encodes a JS string as an N-Triples quoted literal (plain `xsd:string`). */
export function rdfLiteral(value: string): string {
  let out = '"';
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

/**
 * Decodes an N-Triples literal term as returned in SPARQL bindings and `wm/quads`
 * (`"text"`, `"text"@en`, `"text"^^<datatype>`). Returns undefined for IRIs and blank nodes.
 */
export function parseRdfLiteral(term: string): string | undefined {
  const match = /^"((?:[^"\\]|\\.)*)"(?:@[A-Za-z0-9-]+|\^\^<[^>]*>)?$/su.exec(term.trim());
  if (!match) return undefined;
  return match[1].replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/gsu, (_m, esc: string) => {
    switch (esc[0]) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case 'b':
        return '\b';
      case 'f':
        return '\f';
      case 'u':
      case 'U':
        return String.fromCodePoint(Number.parseInt(esc.slice(1), 16));
      default:
        return esc;
    }
  });
}

function q(subject: string, predicate: string, object: string): DkgQuad {
  return { subject, predicate, object, graph: '' };
}

export function itemSubjectIri(itemId: string): string {
  return `urn:dkg-mini:item:${encodeURIComponent(itemId)}`;
}

/**
 * Maps a workspace item to plain-literal quads. Dates are sent as plain strings so the node
 * stores them byte-for-byte (typed `xsd:dateTime` literals are canonicalised by the store).
 */
export function buildWorkspaceItemQuads(item: WorkspaceItem): DkgQuad[] {
  const s = itemSubjectIri(item.id);
  const isAction = item.mode === 'plan' || item.mode === 'handoff' || item.mode === 'message';
  const quads: DkgQuad[] = [
    // IRIs are sent bare: the node accepts bare or <bracketed> and always returns them bare.
    q(s, RDF_TYPE, `${SCHEMA}${isAction ? 'Action' : 'NoteDigitalDocument'}`),
    q(s, `${SCHEMA}identifier`, rdfLiteral(item.id)),
    q(s, `${SCHEMA}name`, rdfLiteral(item.title)),
    q(s, `${SCHEMA}text`, rdfLiteral(item.body)),
    q(s, `${SCHEMA}dateCreated`, rdfLiteral(item.createdAt)),
    q(s, `${SCHEMA}dateModified`, rdfLiteral(item.updatedAt)),
    q(s, `${SCHEMA}actionStatus`, rdfLiteral(item.status)),
    q(s, `${DKGM_VOCAB}mode`, rdfLiteral(item.mode)),
    q(s, `${DKGM_VOCAB}senderId`, rdfLiteral(item.senderId)),
    q(s, `${DKGM_VOCAB}senderHandle`, rdfLiteral(item.senderHandle)),
    q(s, `${DKGM_VOCAB}senderKind`, rdfLiteral(item.senderKind)),
  ];
  if (item.dueAt) quads.push(q(s, `${SCHEMA}scheduledTime`, rdfLiteral(item.dueAt)));
  const recipients = [...(item.recipient ? [item.recipient] : []), ...(item.recipients ?? [])];
  const seen = new Set<string>();
  for (const r of recipients) {
    const key = (r.actorId ?? r.handle ?? '').toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    quads.push(q(s, `${DKGM_VOCAB}recipient`, rdfLiteral(r.actorId ?? r.handle!)));
  }
  return quads;
}

/** One SWM packet as a single-subject asset; the subject is unique per asset name. */
export function buildSwmPacketQuads(input: {
  assetName: string;
  packetId: string;
  envelope: string;
  sentAt: string;
}): DkgQuad[] {
  const s = `urn:dkg-mini:packet:${encodeURIComponent(input.assetName)}`;
  return [
    q(s, SWM_PREDICATES.envelope, rdfLiteral(input.envelope)),
    q(s, SWM_PREDICATES.packetId, rdfLiteral(input.packetId)),
    q(s, SWM_PREDICATES.sentAt, rdfLiteral(input.sentAt)),
    q(s, SWM_PREDICATES.format, rdfLiteral(SWM_PACKET_FORMAT_V2)),
  ];
}

/** Canonical form used to compare quad sets (the node does not preserve order). */
export function quadKey(quad: DkgQuad): string {
  return `${quad.subject}\u0000${quad.predicate}\u0000${quad.object}\u0000${quad.graph}`;
}

export function sameQuadSet(a: DkgQuad[], b: DkgQuad[]): boolean {
  if (a.length !== b.length) return false;
  const keys = new Set(a.map(quadKey));
  return b.every((quad) => keys.has(quadKey(quad)));
}

export const HANDOFF_PREDICATES = {
  jsonLd: 'urn:dkg-msg:handoff:v1#jsonLd',
  handoffId: 'urn:dkg-msg:handoff:v1#handoffId',
  sessionId: 'urn:dkg-msg:handoff:v1#sessionId',
  docType: 'urn:dkg-msg:handoff:v1#docType',
  createdAt: 'urn:dkg-msg:handoff:v1#createdAt',
} as const;

export function buildHandoffJsonLdQuads(doc: Record<string, unknown>): DkgQuad[] {
  const subject = typeof doc['@id'] === 'string' && doc['@id'].trim()
    ? doc['@id'].trim()
    : `urn:dkg-msg:handoff:${String(doc.handoffId ?? Date.now())}`;
  const docType = String(doc['@type'] ?? 'HandoffContext');
  const handoffId = String(doc.handoffId ?? '');
  const sessionId = String(doc.sessionId ?? '');
  const timestamp = String(doc.createdAt ?? doc.completedAt ?? new Date().toISOString());
  const serialized = JSON.stringify(doc);

  return [
    q(subject, RDF_TYPE, `urn:dkg-msg:handoff:v1:${docType}`),
    q(subject, HANDOFF_PREDICATES.docType, rdfLiteral(docType)),
    q(subject, HANDOFF_PREDICATES.handoffId, rdfLiteral(handoffId)),
    q(subject, HANDOFF_PREDICATES.sessionId, rdfLiteral(sessionId)),
    q(subject, HANDOFF_PREDICATES.createdAt, rdfLiteral(timestamp)),
    q(subject, HANDOFF_PREDICATES.jsonLd, rdfLiteral(serialized)),
  ];
}

export function extractHandoffJsonLdFromQuads(
  quads: DkgQuad[],
): Record<string, unknown> | undefined {
  for (const quad of quads) {
    if (quad.predicate !== HANDOFF_PREDICATES.jsonLd) continue;
    const raw = parseRdfLiteral(quad.object);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore malformed JSON literal
    }
  }
  return undefined;
}
