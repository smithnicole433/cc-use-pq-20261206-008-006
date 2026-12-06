import { ensure, fields, found, hex, id, list, number, oneOf, text, unique } from '../contract.js';
import { append } from '../trust/ledger.js';
import { canonical, getSigningKey, registerKey, sha256, verifyDocument } from '../trust/signatures.js';
import { contentInfo, formats, maxArtifactBytes } from './content.js';

export function registerExhibit(store, actor, input, at) {
  fields(input, ['exhibit', 'label']);
  const exhibit = id(input.exhibit, 'exhibit');
  const label = text(input.label, 'label');
  ensure(!store.one('SELECT 1 FROM exhibits WHERE name = ?', exhibit), 409, 'EXHIBIT_EXISTS');
  store.run('INSERT INTO exhibits (name, label, created_at) VALUES (?, ?, ?)', exhibit, label, at);
  append(store, at, 'exhibit.registered', actor.name, exhibit, { label });
  return { exhibit, label };
}

export function registerCuratorKey(store, actor, input, at) {
  fields(input, ['keyId', 'curator', 'publicKey']);
  const owner = found(store.one('SELECT role, disabled_at FROM principals WHERE name = ?',
    id(input.curator, 'curator')), 'PRINCIPAL_UNKNOWN');
  ensure(owner.role === 'curator' && owner.disabled_at === null, 409, 'CURATOR_INACTIVE');
  registerKey(store, {
    name: input.keyId,
    purpose: 'exhibit',
    owner: input.curator,
    material: input.publicKey,
    at
  });
  append(store, at, 'exhibit-key.registered', actor.name, input.keyId, { curator: input.curator });
  return { keyId: input.keyId, curator: input.curator };
}

export function parseManifest(body) {
  fields(body, ['schema', 'exhibit', 'serial', 'keyId', 'items']);
  number(body.schema, 'schema', 1, 1);
  id(body.exhibit, 'exhibit');
  number(body.serial, 'serial', 1);
  id(body.keyId, 'keyId');
  list(body.items, 'items', 1, 24);
  for (const item of body.items) {
    fields(item, ['slot', 'digest', 'size', 'format']);
    id(item.slot, 'slot');
    hex(item.digest);
    number(item.size, 'size', 1, maxArtifactBytes);
    oneOf(item.format, formats, 'format');
  }
  unique(body.items.map(item => item.slot), 'slot');
  return body;
}

export function manifestView(store, digest) {
  const row = found(store.one(`SELECT m.*, d.decision, d.reviewer, d.reason,
      d.decided_at, w.withdrawn_at, w.reason AS withdrawal_reason,
      k.material, k.disabled_at AS key_disabled_at
    FROM manifests m
    JOIN signing_keys k ON k.name = m.signer
    LEFT JOIN decisions d ON d.manifest = m.digest
    LEFT JOIN withdrawals w ON w.manifest = m.digest
    WHERE m.digest = ?`, hex(digest)), 'MANIFEST_UNKNOWN');
  return {
    digest: row.digest,
    body: JSON.parse(row.signed_body),
    signature: row.signature,
    publicKey: row.material,
    curator: row.curator,
    submittedAt: row.submitted_at,
    decision: row.decision ? {
      result: row.decision,
      reviewer: row.reviewer,
      reason: row.reason,
      at: row.decided_at
    } : null,
    withdrawal: row.withdrawn_at === null ? null : {
      reason: row.withdrawal_reason,
      at: row.withdrawn_at
    },
    keyDisabledAt: row.key_disabled_at
  };
}

export function submitManifest(store, actor, request, at) {
  fields(request, ['body', 'signature']);
  const body = parseManifest(request.body);
  const key = getSigningKey(store, body.keyId, 'exhibit');
  ensure(key.owner === actor.name, 403, 'SIGNER_OWNER_MISMATCH');
  ensure(key.disabled_at === null, 409, 'SIGNER_DISABLED');
  verifyDocument(key.material, 'exhibit', body, request.signature);
  const encoded = canonical(body);
  const digest = sha256(encoded);
  const existing = store.one('SELECT digest FROM manifests WHERE exhibit = ? AND serial = ?',
    body.exhibit, body.serial);
  if (existing) {
    ensure(existing.digest === digest, 409, 'SERIAL_ALREADY_BOUND');
    return { ...manifestView(store, digest), repeated: true };
  }
  found(store.one('SELECT 1 FROM exhibits WHERE name = ?', body.exhibit), 'EXHIBIT_UNKNOWN');
  for (const item of body.items) {
    const content = contentInfo(store, item.digest);
    ensure(content.size === item.size, 422, 'MANIFEST_SIZE_MISMATCH', { slot: item.slot });
  }
  store.run(`INSERT INTO manifests
    (digest, exhibit, serial, signed_body, signer, signature, curator, submitted_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  digest, body.exhibit, body.serial, encoded, body.keyId, request.signature, actor.name, at);
  for (const item of body.items) {
    store.run('INSERT INTO manifest_items VALUES (?, ?, ?, ?)', digest, item.slot, item.digest, item.format);
  }
  append(store, at, 'manifest.submitted', actor.name, digest, {
    exhibit: body.exhibit, serial: body.serial, keyId: body.keyId
  });
  return { ...manifestView(store, digest), repeated: false };
}

export function decideManifest(store, actor, digest, input, at) {
  fields(input, ['result', 'reason']);
  const result = oneOf(input.result, ['approved', 'rejected'], 'result');
  const reason = text(input.reason, 'reason');
  const view = manifestView(store, digest);
  ensure(view.curator !== actor.name, 403, 'INDEPENDENT_REVIEW_REQUIRED');
  ensure(view.withdrawal === null && view.keyDisabledAt === null, 409, 'MANIFEST_UNTRUSTED');
  if (view.decision) {
    ensure(view.decision.result === result && view.decision.reason === reason &&
      view.decision.reviewer === actor.name, 409, 'REVIEW_ALREADY_FINAL');
    return { ...view, repeated: true };
  }
  store.run('INSERT INTO decisions VALUES (?, ?, ?, ?, ?)', digest, actor.name, result, reason, at);
  append(store, at, 'manifest.reviewed', actor.name, digest, { result, reason });
  return { ...manifestView(store, digest), repeated: false };
}

export function eligibleManifest(store, digest) {
  const view = manifestView(store, digest);
  ensure(view.decision?.result === 'approved', 409, 'APPROVAL_REQUIRED');
  ensure(view.withdrawal === null && view.keyDisabledAt === null, 409, 'MANIFEST_UNTRUSTED');
  return view;
}
