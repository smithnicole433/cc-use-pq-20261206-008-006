import { ensure, fields, found, hex, id, number, text } from '../contract.js';
import { append } from '../trust/ledger.js';
import { canonical, getSigningKey, sha256, verifyDocument } from '../trust/signatures.js';
import { contentInfo, verifiedBytes } from './content.js';
import { manifestView } from './catalog.js';
import { channelState } from './channels.js';

const excerptFields = ['schema', 'exhibit', 'keyId', 'excerpt', 'manifest', 'slot',
  'first', 'last', 'content'];
const excerptOptional = ['label', 'authorization'];

export function parseExcerpt(body) {
  fields(body, excerptFields, excerptOptional);
  number(body.schema, 'schema', 1, 1);
  id(body.exhibit, 'exhibit');
  id(body.keyId, 'keyId');
  id(body.excerpt, 'excerpt');
  hex(body.manifest, 'manifest');
  id(body.slot, 'slot');
  number(body.first, 'first');
  number(body.last, 'last');
  ensure(body.first <= body.last, 422, 'INVALID_EXCERPT_RANGE');
  hex(body.content, 'content');
  if (Object.hasOwn(body, 'label')) text(body.label, 'label');
  if (Object.hasOwn(body, 'authorization')) text(body.authorization, 'authorization', 480);
  return body;
}

export function excerptView(store, digest) {
  const row = found(store.one('SELECT * FROM excerpts WHERE digest = ?', hex(digest)), 'EXCERPT_UNKNOWN');
  const manifest = manifestView(store, row.manifest);
  const decision = store.one('SELECT * FROM excerpt_decisions WHERE excerpt = ?', row.digest);
  const key = store.one('SELECT material FROM signing_keys WHERE name = ?', row.signer);
  return {
    digest: row.digest,
    body: JSON.parse(row.signed_body),
    signature: row.signature,
    publicKey: key.material,
    curator: row.curator,
    submittedAt: row.submitted_at,
    content: row.content,
    manifest: {
      digest: manifest.digest,
      body: manifest.body,
      signature: manifest.signature,
      publicKey: manifest.publicKey,
      decision: manifest.decision,
      withdrawal: manifest.withdrawal,
      keyDisabledAt: manifest.keyDisabledAt
    },
    decision: decision === undefined ? null : {
      result: decision.decision,
      reviewer: decision.reviewer,
      reason: decision.reason,
      at: decision.decided_at
    }
  };
}

function approvedContent(store, body) {
  const manifest = manifestView(store, body.manifest);
  ensure(manifest.body.exhibit === body.exhibit, 409, 'WRONG_EXHIBIT');
  const item = found(manifest.body.items.find(entry => entry.slot === body.slot), 'SLOT_UNKNOWN');
  const size = contentInfo(store, item.digest).size;
  ensure(body.last < size, 422, 'EXCERPT_BOUNDS_EXCEEDED', {
    size, first: body.first, last: body.last
  });
  const bytes = verifiedBytes(store, item.digest).subarray(body.first, body.last + 1);
  const content = sha256(bytes);
  ensure(body.content === content, 422, 'EXCERPT_CONTENT_MISMATCH', { content });
  return { item, size, content };
}

export function submitExcerpt(store, actor, request, at) {
  fields(request, ['body', 'signature']);
  const body = parseExcerpt(request.body);
  const key = getSigningKey(store, body.keyId, 'exhibit');
  ensure(key.owner === actor.name, 403, 'SIGNER_OWNER_MISMATCH');
  ensure(key.disabled_at === null, 409, 'SIGNER_DISABLED');
  verifyDocument(key.material, 'excerpt', body, request.signature);
  const { content } = approvedContent(store, body);
  const encoded = canonical(body);
  const digest = sha256(encoded);
  const existing = store.one('SELECT digest FROM excerpts WHERE manifest = ? AND excerpt = ?',
    body.manifest, body.excerpt);
  if (existing) {
    ensure(existing.digest === digest, 409, 'EXCERPT_ALREADY_BOUND');
    return { ...excerptView(store, digest), content, repeated: true };
  }
  store.run(`INSERT INTO excerpts
    (digest, manifest, exhibit, excerpt, slot, first, last, content, signed_body,
      signer, signature, curator, submitted_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  digest, body.manifest, body.exhibit, body.excerpt, body.slot, body.first, body.last, content,
  encoded, body.keyId, request.signature, actor.name, at);
  append(store, at, 'excerpt.submitted', actor.name, digest, {
    exhibit: body.exhibit, excerpt: body.excerpt, manifest: body.manifest,
    slot: body.slot, first: body.first, last: body.last, content
  });
  return { ...excerptView(store, digest), content, repeated: false };
}

export function decideExcerpt(store, actor, digest, input, at) {
  fields(input, ['result', 'reason']);
  const result = input.result === 'approved' || input.result === 'rejected' ? input.result : null;
  ensure(result !== null, 422, 'INVALID_CHOICE', { field: 'result', values: ['approved', 'rejected'] });
  const reason = text(input.reason, 'reason');
  const view = excerptView(store, digest);
  ensure(view.curator !== actor.name, 403, 'INDEPENDENT_REVIEW_REQUIRED');
  ensure(view.manifest.withdrawal === null && view.manifest.keyDisabledAt === null,
    409, 'MANIFEST_UNTRUSTED');
  if (view.decision) {
    ensure(view.decision.result === result && view.decision.reason === reason &&
      view.decision.reviewer === actor.name, 409, 'REVIEW_ALREADY_FINAL');
    return { ...view, repeated: true };
  }
  store.run('INSERT INTO excerpt_decisions VALUES (?, ?, ?, ?, ?)',
    view.digest, actor.name, result, reason, at);
  append(store, at, 'excerpt.reviewed', actor.name, view.digest, {
    result, reason, manifest: view.body.manifest, excerpt: view.body.excerpt
  });
  return { ...excerptView(store, view.digest), repeated: false };
}

function versionState(store, channel, manifestDigest) {
  let view;
  try {
    view = manifestView(store, manifestDigest);
  } catch {
    return { state: 'unavailable', reason: 'manifest_unknown' };
  }
  if (view.withdrawal !== null) return { state: 'blocked', reason: 'manifest_withdrawn' };
  if (view.keyDisabledAt !== null) return { state: 'blocked', reason: 'exhibit_key_disabled' };
  if (view.decision?.result !== 'approved') return { state: 'unavailable', reason: 'approval_required' };
  if (channel.manifest === null) return { state: 'unavailable', reason: 'channel_empty' };
  if (channel.manifest !== manifestDigest) return { state: 'superseded', reason: 'version_changed' };
  return { state: 'available', view };
}

export function effectiveVersion(store, channel) {
  return versionState(store, channel, channel.manifest);
}

function publication(store, venue, exhibit, digest) {
  return store.one(`SELECT * FROM excerpt_publications
    WHERE venue = ? AND exhibit = ? AND excerpt = ?`, venue, exhibit, hex(digest));
}

export function effectiveExcerpt(store, venue, exhibit, digest) {
  const pub = publication(store, venue, exhibit, digest);
  found(pub, 'EXCERPT_UNKNOWN');
  const channel = channelState(store, venue, exhibit);
  const view = excerptView(store, pub.excerpt);
  if (pub.withdrawn_at !== null) {
    return { publication: pub, view, state: 'withdrawn', reason: 'excerpt_withdrawn' };
  }
  const version = versionState(store, channel, pub.manifest);
  if (version.state !== 'available') return { publication: pub, view, ...version };
  if (view.decision?.result !== 'approved') {
    return { publication: pub, view, state: 'unavailable', reason: 'approval_required' };
  }
  const item = version.view.body.items.find(entry => entry.slot === pub.slot);
  if (!item) return { publication: pub, view, state: 'unavailable', reason: 'slot_missing' };
  const size = contentInfo(store, item.digest).size;
  ensure(pub.first <= pub.last && pub.last < size, 503, 'STORED_ARTIFACT_CORRUPT');
  const content = sha256(verifiedBytes(store, item.digest).subarray(pub.first, pub.last + 1));
  return {
    publication: pub, view, state: 'available', manifest: version.view, item, size,
    content, pin: view.body.content, first: pub.first, last: pub.last
  };
}

export function collectExcerpts(store, venue, exhibit, states) {
  const channel = channelState(store, venue, exhibit);
  const rows = store.all(`SELECT excerpt FROM excerpt_publications
    WHERE venue = ? AND exhibit = ? AND withdrawn_at IS NULL
    ORDER BY published_at, excerpt`, venue, exhibit);
  const result = [];
  for (const row of rows) {
    const live = effectiveExcerpt(store, venue, exhibit, row.excerpt);
    if (states.includes(live.state)) result.push(live);
  }
  return { channel, excerpts: result };
}

export function liveExcerpts(store, venue, exhibit) {
  return collectExcerpts(store, venue, exhibit, ['available']);
}

export function excerptPublications(store, digest) {
  return store.all(`SELECT venue, exhibit, manifest, slot, first, last, published_at,
      adjusted_at, withdrawn_at, withdrawal_reason
    FROM excerpt_publications WHERE excerpt = ? ORDER BY published_at, venue`, hex(digest));
}

export function publishedExcerpts(store, venue, exhibit) {
  channelState(store, venue, exhibit);
  return store.all(`SELECT excerpt, manifest, slot, first, last, published_at, adjusted_at,
      withdrawn_at, withdrawal_reason FROM excerpt_publications
    WHERE venue = ? AND exhibit = ?
    ORDER BY published_at, excerpt`, venue, exhibit);
}

function publicationView(store, pub) {
  const excerpt = excerptView(store, pub.excerpt);
  return {
    venue: pub.venue,
    exhibit: pub.exhibit,
    excerpt: pub.excerpt,
    name: excerpt.body.excerpt,
    label: excerpt.body.label ?? null,
    authorization: excerpt.body.authorization ?? null,
    manifest: pub.manifest,
    slot: pub.slot,
    first: pub.first,
    last: pub.last,
    approvedFirst: excerpt.body.first,
    approvedLast: excerpt.body.last,
    publishedAt: pub.published_at,
    adjustedAt: pub.adjusted_at,
    withdrawnAt: pub.withdrawn_at,
    withdrawalReason: pub.withdrawal_reason
  };
}

export function publishExcerpt(store, actor, venue, exhibit, input, at) {
  fields(input, ['excerpt'], ['expectedEpoch']);
  const digest = hex(input.excerpt, 'excerpt');
  if (Object.hasOwn(input, 'expectedEpoch')) number(input.expectedEpoch, 'expectedEpoch');
  const channel = channelState(store, venue, exhibit);
  ensure(channel.manifest !== null, 409, 'CHANNEL_EMPTY');
  const view = excerptView(store, digest);
  ensure(view.body.exhibit === exhibit, 409, 'WRONG_EXHIBIT');
  ensure(view.decision?.result === 'approved', 409, 'APPROVAL_REQUIRED');
  ensure(view.body.manifest === channel.manifest, 409, 'VERSION_CHANGED', { manifest: channel.manifest });
  const version = versionState(store, channel, view.body.manifest);
  ensure(version.state === 'available', 409,
    version.state === 'blocked' || version.state === 'superseded' ? 'MANIFEST_UNTRUSTED' : 'VERSION_CHANGED',
    { reason: version.reason });
  const existing = publication(store, venue, exhibit, digest);
  if (existing) {
    ensure(existing.withdrawn_at === null, 409, 'EXCERPT_WITHDRAWN');
    ensure(existing.first === view.body.first && existing.last === view.body.last,
      409, 'EXCERPT_ALREADY_PUBLISHED');
    return { ...publicationView(store, existing), repeated: true };
  }
  if (Object.hasOwn(input, 'expectedEpoch')) {
    ensure(channel.epoch === input.expectedEpoch, 409, 'CHANNEL_CHANGED', { epoch: channel.epoch });
  }
  store.run(`INSERT INTO excerpt_publications
    (venue, exhibit, manifest, excerpt, slot, first, last, publisher, published_at, adjusted_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  venue, exhibit, view.body.manifest, digest, view.body.slot, view.body.first, view.body.last,
  actor.name, at, at);
  append(store, at, 'excerpt.published', actor.name, digest, {
    venue, exhibit, manifest: view.body.manifest, excerpt: view.body.excerpt,
    slot: view.body.slot, first: view.body.first, last: view.body.last
  });
  return { ...publicationView(store, publication(store, venue, exhibit, digest)), repeated: false };
}

export function adjustExcerpt(store, actor, venue, exhibit, digest, input, at) {
  fields(input, ['first', 'last'], ['expectedFirst', 'expectedLast']);
  const first = number(input.first, 'first');
  const last = number(input.last, 'last');
  ensure(first <= last, 422, 'INVALID_EXCERPT_RANGE');
  const pub = found(publication(store, venue, exhibit, digest), 'EXCERPT_UNKNOWN');
  ensure(pub.withdrawn_at === null, 409, 'EXCERPT_WITHDRAWN');
  const view = excerptView(store, pub.excerpt);
  ensure(view.decision?.result === 'approved', 409, 'APPROVAL_REQUIRED');
  const channel = channelState(store, venue, exhibit);
  ensure(channel.manifest === pub.manifest, 409, 'VERSION_CHANGED', { manifest: channel.manifest });
  ensure(first >= view.body.first && last <= view.body.last, 422, 'EXCERPT_BOUNDS_EXCEEDED', {
    approvedFirst: view.body.first, approvedLast: view.body.last
  });
  if (Object.hasOwn(input, 'expectedFirst') || Object.hasOwn(input, 'expectedLast')) {
    ensure(Object.hasOwn(input, 'expectedFirst') && Object.hasOwn(input, 'expectedLast'),
      422, 'EXPECTED_BOUNDS_REQUIRED');
    number(input.expectedFirst, 'expectedFirst');
    number(input.expectedLast, 'expectedLast');
    ensure(pub.first === input.expectedFirst && pub.last === input.expectedLast,
      409, 'EXCERPT_BOUNDS_CHANGED', { first: pub.first, last: pub.last });
  }
  if (pub.first === first && pub.last === last) {
    return { ...publicationView(store, pub), repeated: true };
  }
  store.run(`UPDATE excerpt_publications SET first = ?, last = ?, adjusted_at = ?
    WHERE venue = ? AND exhibit = ? AND excerpt = ?`, first, last, at, venue, exhibit, pub.excerpt);
  append(store, at, 'excerpt.adjusted', actor.name, pub.excerpt, {
    venue, exhibit, manifest: pub.manifest, previousFirst: pub.first, previousLast: pub.last,
    first, last
  });
  return {
    ...publicationView(store, publication(store, venue, exhibit, pub.excerpt)),
    repeated: false
  };
}

export function withdrawExcerpt(store, actor, venue, exhibit, digest, input, at) {
  fields(input, ['reason']);
  const reason = text(input.reason, 'reason');
  const pub = found(publication(store, venue, exhibit, digest), 'EXCERPT_UNKNOWN');
  if (pub.withdrawn_at !== null) {
    ensure(pub.withdrawal_reason === reason, 409, 'WITHDRAWAL_ALREADY_RECORDED');
    return { ...publicationView(store, pub), repeated: true };
  }
  store.run(`UPDATE excerpt_publications SET withdrawn_at = ?, withdrawal_reason = ?
    WHERE venue = ? AND exhibit = ? AND excerpt = ?`, at, reason, venue, exhibit, pub.excerpt);
  append(store, at, 'excerpt.withdrawn', actor.name, pub.excerpt, {
    scope: 'venue', venue, exhibit, manifest: pub.manifest, reason
  });
  return {
    ...publicationView(store, publication(store, venue, exhibit, pub.excerpt)),
    repeated: false
  };
}

export function withdrawExcerptEverywhere(store, actor, digest, input, at) {
  fields(input, ['reason']);
  const reason = text(input.reason, 'reason');
  excerptView(store, digest);
  const rows = store.all(`SELECT venue, exhibit, withdrawn_at, withdrawal_reason
    FROM excerpt_publications WHERE excerpt = ?`, hex(digest));
  ensure(rows.length > 0, 404, 'EXCERPT_UNKNOWN');
  if (rows.every(row => row.withdrawn_at !== null)) {
    ensure(rows.every(row => row.withdrawal_reason === reason), 409, 'WITHDRAWAL_ALREADY_RECORDED');
    return {
      excerpt: digest,
      publications: rows.map(row => ({
        venue: row.venue, exhibit: row.exhibit,
        withdrawnAt: row.withdrawn_at, withdrawalReason: row.withdrawal_reason
      })), repeated: true
    };
  }
  for (const row of rows.filter(entry => entry.withdrawn_at === null)) {
    store.run(`UPDATE excerpt_publications SET withdrawn_at = ?, withdrawal_reason = ?
      WHERE venue = ? AND exhibit = ? AND excerpt = ?`,
    at, reason, row.venue, row.exhibit, digest);
  }
  append(store, at, 'excerpt.withdrawn', actor.name, digest, {
    scope: 'all-venues', reason, venues: rows.filter(row => row.withdrawn_at === null).map(
      row => ({ venue: row.venue, exhibit: row.exhibit }))
  });
  return {
    excerpt: digest,
    publications: rows.map(row => ({
      venue: row.venue, exhibit: row.exhibit,
      withdrawnAt: row.withdrawn_at ?? at,
      withdrawalReason: row.withdrawal_reason ?? reason
    })),
    repeated: false
  };
}
