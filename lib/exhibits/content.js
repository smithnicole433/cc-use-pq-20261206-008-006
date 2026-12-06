import { ensure, found, hex } from '../contract.js';
import { append } from '../trust/ledger.js';
import { sha256 } from '../trust/signatures.js';

export const maxArtifactBytes = 2 * 1024 * 1024;
export const formats = ['audio/ogg', 'image/png', 'text/plain', 'video/mp4'];

export function ingestArtifact(store, actor, claimedDigest, bytes, at) {
  const digest = hex(claimedDigest);
  ensure(Buffer.isBuffer(bytes) && bytes.length >= 1 && bytes.length <= maxArtifactBytes,
    422, 'INVALID_ARTIFACT_SIZE');
  ensure(sha256(bytes) === digest, 422, 'ARTIFACT_DIGEST_MISMATCH');
  const existing = store.one('SELECT size FROM artifacts WHERE digest = ?', digest);
  if (existing) return { digest, size: existing.size, repeated: true };
  store.run(`INSERT INTO artifacts (digest, size, bytes, uploaded_by, uploaded_at)
    VALUES (?, ?, ?, ?, ?)`, digest, bytes.length, bytes, actor.name, at);
  append(store, at, 'content.ingested', actor.name, digest, { size: bytes.length });
  return { digest, size: bytes.length, repeated: false };
}

export function contentInfo(store, digest) {
  return found(store.one('SELECT digest, size FROM artifacts WHERE digest = ?', digest),
    'ARTIFACT_UNKNOWN');
}

export function verifiedBytes(store, digest) {
  const row = found(store.one('SELECT bytes, size FROM artifacts WHERE digest = ?', digest),
    'ARTIFACT_UNKNOWN');
  const bytes = Buffer.from(row.bytes);
  ensure(row.size === bytes.length && sha256(bytes) === digest, 503, 'STORED_ARTIFACT_CORRUPT');
  return bytes;
}
