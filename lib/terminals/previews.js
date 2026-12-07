import { randomBytes } from 'node:crypto';
import { ensure, fields, found, hex, id, list, number, unique } from '../contract.js';
import { append } from '../trust/ledger.js';
import { canonical, sha256, verifyDocument } from '../trust/signatures.js';
import { channelState } from '../exhibits/channels.js';
import {
  collectExcerpts, effectiveExcerpt, effectiveVersion, excerptView
} from '../exhibits/excerpts.js';
import { verifiedBytes } from '../exhibits/content.js';
import { maxRangeBytes } from './leases.js';
import { terminalProfile } from './inventory.js';

function previewShape(live) {
  return {
    excerpt: live.publication.excerpt,
    name: live.view.body.excerpt,
    label: live.view.body.label ?? null,
    authorization: live.view.body.authorization ?? null,
    manifest: live.manifest.digest,
    slot: live.item.slot,
    digest: live.item.digest,
    size: live.size,
    first: live.first,
    last: live.last,
    content: live.content,
    pin: live.pin,
    bounds: { first: live.view.body.first, last: live.view.body.last }
  };
}

function publicLease(row, excerpts, channel, repeated, manifest) {
  return {
    lease: row.lease,
    terminal: row.terminal,
    venue: row.venue,
    exhibit: row.exhibit,
    epoch: row.epoch,
    openedAt: row.opened_at,
    expiresAt: row.expires_at,
    manifest: {
      digest: row.manifest,
      body: manifest.body,
      signature: manifest.signature
    },
    channel: { epoch: channel.epoch, manifest: channel.manifest },
    excerpts: excerpts.map(previewShape),
    repeated
  };
}

function refresh(store, venue, exhibit, digest) {
  try {
    const live = effectiveExcerpt(store, venue, exhibit, digest);
    return live.state === 'available' ? live : null;
  } catch {
    return null;
  }
}

export function claimPreview(store, actor, exhibit, at, lifetime) {
  const terminal = terminalProfile(store, actor.name);
  ensure(terminal.suspendedAt === null, 409, 'TERMINAL_SUSPENDED');
  const exhibitName = id(exhibit, 'exhibit');
  const channel = channelState(store, terminal.venue, exhibitName);
  ensure(channel.manifest !== null, 409, 'CHANNEL_EMPTY');
  const version = effectiveVersion(store, channel);
  ensure(version.state === 'available', 409, 'MANIFEST_UNTRUSTED', { reason: version.reason });
  const playable = excerpts => excerpts.filter(
    excerpt => terminal.formats.includes(excerpt.item.format));
  const open = store.one(`SELECT * FROM preview_leases
    WHERE terminal = ? AND exhibit = ? AND disposition = 'open'`, terminal.name, exhibitName);
  if (open && open.expires_at > at) {
    ensure(open.manifest === channel.manifest && open.epoch === channel.epoch, 500, 'STALE_OPEN_PREVIEW');
    const held = store.all('SELECT excerpt FROM preview_items WHERE lease = ?', open.lease)
      .map(row => row.excerpt);
    const current = playable(held.map(excerpt => refresh(store, terminal.venue, exhibitName, excerpt))
      .filter(entry => entry !== null));
    const extra = playable(collectExcerpts(store, terminal.venue, exhibitName, ['available']).excerpts
      .filter(entry => !held.includes(entry.publication.excerpt)));
    for (const entry of [...current, ...extra]) {
      ensure(entry.manifest.digest === open.manifest, 500, 'STALE_OPEN_PREVIEW');
    }
    for (const entry of extra) {
      store.run('INSERT INTO preview_items VALUES (?, ?, ?)',
        open.lease, entry.publication.excerpt, entry.publication.slot);
    }
    if (extra.length > 0) {
      append(store, at, 'preview.extended', actor.name, open.lease, {
        venue: terminal.venue, exhibit: exhibitName,
        excerpts: extra.map(entry => entry.publication.excerpt), expiresAt: open.expires_at
      });
    }
    return publicLease(open, [...current, ...extra], channel, true, version.view);
  }
  if (open) {
    store.run(`UPDATE preview_leases SET disposition = 'cancelled', reason = 'expired'
      WHERE lease = ?`, open.lease);
    append(store, at, 'preview.expired', actor.name, open.lease, {
      venue: terminal.venue, exhibit: exhibitName
    });
  }
  const { excerpts } = collectExcerpts(store, terminal.venue, exhibitName, ['available']);
  const supported = playable(excerpts);
  ensure(supported.length > 0, 409, 'NO_EXCERPTS', {
    venue: terminal.venue, exhibit: exhibitName,
    unsupported: excerpts.filter(excerpt => !terminal.formats.includes(excerpt.item.format))
      .map(excerpt => excerpt.publication.excerpt)
  });
  const lease = randomBytes(32).toString('hex');
  const expiresAt = at + lifetime;
  store.run(`INSERT INTO preview_leases
    (lease, terminal, venue, exhibit, manifest, epoch, opened_at, expires_at, disposition)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
  lease, terminal.name, terminal.venue, exhibitName, channel.manifest, channel.epoch, at, expiresAt);
  for (const excerpt of supported) {
    store.run('INSERT INTO preview_items VALUES (?, ?, ?)',
      lease, excerpt.publication.excerpt, excerpt.publication.slot);
  }
  append(store, at, 'preview.opened', actor.name, lease, {
    venue: terminal.venue, exhibit: exhibitName, manifest: channel.manifest, epoch: channel.epoch,
    excerpts: supported.map(excerpt => excerpt.publication.excerpt), expiresAt
  });
  return publicLease(getPreview(store, terminal.name, lease), supported, channel, false, version.view);
}

export function getPreview(store, terminal, leaseId) {
  return found(store.one('SELECT * FROM preview_leases WHERE lease = ? AND terminal = ?',
    hex(leaseId, 'lease'), terminal), 'LEASE_UNKNOWN');
}

export function checkPreview(store, row, at) {
  ensure(row.disposition === 'open', 410, 'LEASE_CLOSED', { reason: row.reason ?? row.disposition });
  ensure(row.expires_at > at, 410, 'LEASE_EXPIRED');
  return row;
}

export function cancelPreview(store, actor, leaseId, at) {
  const row = getPreview(store, actor.name, leaseId);
  if (row.disposition === 'cancelled' && row.reason === 'terminal_released') {
    return { lease: leaseId, released: true, repeated: true };
  }
  checkPreview(store, row, at);
  store.run(`UPDATE preview_leases SET disposition = 'cancelled', reason = 'terminal_released'
    WHERE lease = ?`, leaseId);
  append(store, at, 'preview.released', actor.name, leaseId, {
    venue: row.venue, exhibit: row.exhibit, manifest: row.manifest
  });
  return { lease: leaseId, released: true, repeated: false };
}

export function boundedPreviewRange(range, size, live) {
  ensure(typeof range === 'string', 400, 'RANGE_REQUIRED');
  const match = /^bytes=(0|[1-9]\d{0,7})-(0|[1-9]\d{0,7})$/.exec(range);
  const bounds = { size, maxRangeBytes, first: live.first, last: live.last };
  ensure(match !== null, 416, 'INVALID_RANGE', bounds);
  const first = Number(match[1]);
  const requestedLast = Number(match[2]);
  ensure(first <= requestedLast && requestedLast < size && first >= live.first &&
    first <= live.last, 416, 'INVALID_RANGE', bounds);
  const last = Math.min(requestedLast, live.last);
  ensure(last - first + 1 <= maxRangeBytes, 416, 'INVALID_RANGE', bounds);
  return { first, last };
}

export function readPreview(store, actor, leaseId, excerptName, headers, at) {
  const row = checkPreview(store, getPreview(store, actor.name, leaseId), at);
  const item = found(store.one(`SELECT excerpt FROM preview_items WHERE lease = ? AND excerpt = ?`,
    row.lease, hex(excerptName, 'excerpt')), 'EXCERPT_UNKNOWN');
  const live = effectiveExcerpt(store, row.venue, row.exhibit, item.excerpt);
  ensure(live.state === 'available', 410, 'EXCERPT_UNAVAILABLE', { reason: live.reason });
  ensure(live.manifest.digest === row.manifest, 410, 'LEASE_CHANNEL_CHANGED');
  ensure(headers.ifMatch === '"' + live.pin + '"', 412, 'CONTENT_PIN_REQUIRED');
  const bytes = verifiedBytes(store, live.item.digest);
  const { first, last } = boundedPreviewRange(headers.range, bytes.length, live);
  return {
    body: bytes.subarray(first, last + 1),
    digest: live.item.digest,
    content: live.content,
    first, last, size: bytes.length,
    excerptFirst: live.first,
    excerptLast: live.last
  };
}

function receiptBody(body) {
  fields(body, ['schema', 'terminal', 'keyId', 'lease', 'manifest', 'epoch', 'items']);
  number(body.schema, 'schema', 1, 1);
  id(body.terminal, 'terminal');
  id(body.keyId, 'keyId');
  hex(body.lease, 'lease');
  hex(body.manifest, 'manifest');
  number(body.epoch, 'epoch', 1);
  list(body.items, 'items', 1, 24);
  for (const item of body.items) {
    fields(item, ['excerpt', 'content']);
    hex(item.excerpt, 'excerpt');
    hex(item.content, 'content');
  }
  unique(body.items.map(item => item.excerpt), 'excerpt');
  return body;
}

export function confirmPreviews(store, actor, request, at) {
  fields(request, ['body', 'signature']);
  const body = receiptBody(request.body);
  const terminal = terminalProfile(store, actor.name);
  ensure(body.terminal === terminal.name && body.keyId === terminal.keyId, 403, 'TERMINAL_SIGNER_MISMATCH');
  const lease = getPreview(store, terminal.name, body.lease);
  ensure(lease.manifest === body.manifest && lease.epoch === body.epoch, 409, 'RECEIPT_OFFER_MISMATCH');
  const key = store.one('SELECT * FROM signing_keys WHERE name = ?', body.keyId);
  ensure(key?.purpose === 'terminal' && key.owner === terminal.name && key.disabled_at === null,
    403, 'TERMINAL_KEY_INACTIVE');
  verifyDocument(key.material, 'preview', body, request.signature);
  const digest = sha256(canonical(body));
  const historical = store.one('SELECT lease, received_at FROM preview_receipts WHERE digest = ?', digest);
  if (historical) {
    ensure(historical.lease === lease.lease, 409, 'RECEIPT_ALREADY_RECORDED');
    return {
      receipt: { digest, acceptedAt: historical.received_at, repeated: true },
      previews: preparedFor(store, terminal.name, lease.exhibit, digest),
      screen: previewScreen(store, terminal.name, lease.exhibit)
    };
  }
  checkPreview(store, lease, at);
  const held = new Map(store.all('SELECT excerpt FROM preview_items WHERE lease = ?', lease.lease)
    .map(row => [row.excerpt, true]));
  ensure(held.size > 0, 410, 'LEASE_CLOSED');
  const resolved = [];
  for (const item of body.items) {
    ensure(held.has(item.excerpt), 422, 'RECEIPT_INVENTORY_MISMATCH', { excerpt: item.excerpt });
    const live = effectiveExcerpt(store, lease.venue, lease.exhibit, item.excerpt);
    ensure(live.state === 'available', 410, 'EXCERPT_UNAVAILABLE', { reason: live.reason });
    ensure(live.content === item.content, 422, 'RECEIPT_CONTENT_MISMATCH', { excerpt: item.excerpt });
    resolved.push({ item, live });
  }
  store.run(`INSERT INTO preview_receipts
    (digest, lease, terminal, exhibit, manifest, signed_body, signer, signature, received_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  digest, lease.lease, terminal.name, lease.exhibit, lease.manifest,
  canonical(body), key.name, request.signature, at);
  for (const { live } of resolved) {
    store.run(`INSERT INTO preview_receipt_items
      (receipt, excerpt, slot, first, last, content) VALUES (?, ?, ?, ?, ?, ?)`,
    digest, live.publication.excerpt, live.item.slot, live.first, live.last, live.content);
    store.run(`INSERT INTO prepared_excerpts
      (terminal, exhibit, excerpt, lease, receipt, manifest, slot, first, last, content, prepared_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(terminal, exhibit, excerpt) DO UPDATE SET
        lease = excluded.lease, receipt = excluded.receipt, manifest = excluded.manifest,
        slot = excluded.slot, first = excluded.first, last = excluded.last,
        content = excluded.content, prepared_at = excluded.prepared_at`,
    terminal.name, lease.exhibit, live.publication.excerpt, lease.lease, digest,
    lease.manifest, live.item.slot, live.first, live.last, live.content, at);
  }
  append(store, at, 'preview.prepared', terminal.name, lease.lease, {
    venue: lease.venue, exhibit: lease.exhibit, manifest: lease.manifest, epoch: lease.epoch,
    receipt: digest, excerpts: resolved.map(({ live }) => live.publication.excerpt)
  });
  return {
    receipt: { digest, acceptedAt: at, repeated: false },
    previews: preparedFor(store, terminal.name, lease.exhibit, digest),
    screen: previewScreen(store, terminal.name, lease.exhibit)
  };
}

function preparedFor(store, terminal, exhibit, digest) {
  return store.all(`SELECT excerpt, manifest, slot, first, last, content, prepared_at
    FROM prepared_excerpts WHERE terminal = ? AND exhibit = ? AND receipt = ?
    ORDER BY excerpt`, terminal, exhibit, digest);
}

function previewScreen(store, terminal, exhibit) {
  const terminalName = id(terminal, 'terminal');
  const profile = terminalProfile(store, terminalName);
  return previewStates(store, terminalName, profile.venue, id(exhibit, 'exhibit'));
}

export function previewStates(store, terminal, venue, exhibit) {
  const prepared = new Map(store.all(`SELECT * FROM prepared_excerpts
    WHERE terminal = ? AND exhibit = ?`, terminal, exhibit)
    .map(row => [row.excerpt, row]));
  const channel = store.one('SELECT epoch, active_digest FROM channels WHERE venue = ? AND exhibit = ?',
    venue, exhibit);
  if (channel === undefined) return { channel: null, excerpts: [] };
  const publications = store.all(`SELECT excerpt FROM excerpt_publications
    WHERE venue = ? AND exhibit = ? ORDER BY published_at, excerpt`, venue, exhibit);
  const excerpts = publications.map(({ excerpt }) => {
    const row = prepared.get(excerpt);
    const detail = excerptView(store, excerpt);
    let live;
    try {
      live = effectiveExcerpt(store, venue, exhibit, excerpt);
    } catch (error) {
      live = { state: 'unavailable', reason: error.code === 'EXCERPT_UNKNOWN'
        ? 'excerpt_unknown' : 'artifact_unavailable', manifest: null };
    }
    let state;
    let reason = null;
    if (live.state === 'withdrawn') {
      state = 'stopped';
      reason = 'excerpt_withdrawn';
    } else if (live.state === 'blocked') {
      state = 'stopped';
      reason = live.reason;
    } else if (live.state === 'superseded') {
      state = 'stale';
      reason = 'version_changed';
    } else if (live.state !== 'available') {
      state = 'unavailable';
      reason = live.reason;
    } else if (row && row.content === live.content && row.first === live.first &&
        row.last === live.last && row.manifest === live.manifest.digest) {
      state = 'prepared';
    } else if (row) {
      state = 'unverified';
      reason = 'bounds_changed';
    } else {
      state = 'unverified';
      reason = 'not_prepared';
    }
    return {
      excerpt, name: detail.body.excerpt, label: detail.body.label ?? null,
      authorization: detail.body.authorization ?? null,
      manifest: live.manifest?.digest ?? detail.body.manifest,
      approvedFirst: detail.body.first,
      approvedLast: detail.body.last,
      state, reason,
      content: state === 'prepared' ? row.content : null,
      pin: state === 'prepared' ? detail.body.content : null,
      first: state === 'prepared' ? row.first : null,
      last: state === 'prepared' ? row.last : null,
      preparedAt: state === 'prepared' ? row.prepared_at : null,
      playable: state === 'prepared' && live.state === 'available'
    };
  });
  return {
    channel: { epoch: channel.epoch, manifest: channel.active_digest },
    excerpts
  };
}
