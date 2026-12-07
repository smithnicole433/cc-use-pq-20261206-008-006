import { ensure, fields, found, hex, id, number, text } from '../contract.js';
import { append } from '../trust/ledger.js';
import { getSigningKey } from '../trust/signatures.js';
import { eligibleManifest, manifestView } from './catalog.js';

export function channelState(store, venue, exhibit) {
  const row = found(store.one('SELECT * FROM channels WHERE venue = ? AND exhibit = ?',
    id(venue, 'venue'), id(exhibit, 'exhibit')), 'CHANNEL_UNKNOWN');
  return { venue, exhibit, epoch: row.epoch, manifest: row.active_digest };
}

export function addChannel(store, actor, input, at) {
  fields(input, ['venue', 'exhibit']);
  const venue = id(input.venue, 'venue');
  const exhibit = id(input.exhibit, 'exhibit');
  found(store.one('SELECT 1 FROM exhibits WHERE name = ?', exhibit), 'EXHIBIT_UNKNOWN');
  ensure(!store.one('SELECT 1 FROM channels WHERE venue = ? AND exhibit = ?', venue, exhibit),
    409, 'CHANNEL_EXISTS');
  store.run('INSERT INTO channels (venue, exhibit) VALUES (?, ?)', venue, exhibit);
  append(store, at, 'channel.registered', actor.name, exhibit, { venue });
  return channelState(store, venue, exhibit);
}

function activate(store, previous, manifest, reason) {
  const epoch = previous.epoch + 1;
  store.run('UPDATE channels SET epoch = ?, active_digest = ? WHERE venue = ? AND exhibit = ?',
    epoch, manifest, previous.venue, previous.exhibit);
  const cancelled = store.run(`UPDATE leases SET disposition = 'cancelled', reason = ?
    WHERE venue = ? AND exhibit = ? AND disposition = 'open'`,
  reason, previous.venue, previous.exhibit).changes;
  const cancelledPreviews = store.run(`UPDATE preview_leases SET disposition = 'cancelled',
    reason = ? WHERE venue = ? AND exhibit = ? AND disposition = 'open'`,
  reason, previous.venue, previous.exhibit).changes;
  return { ...previous, epoch, manifest, cancelled, cancelledPreviews };
}

export function promote(store, actor, venue, exhibit, input, at) {
  fields(input, ['manifest', 'expectedEpoch']);
  const previous = channelState(store, venue, exhibit);
  const manifest = hex(input.manifest, 'manifest');
  number(input.expectedEpoch, 'expectedEpoch');
  const view = eligibleManifest(store, manifest);
  ensure(view.body.exhibit === exhibit, 409, 'WRONG_EXHIBIT');
  const published = store.one(`SELECT epoch, publisher FROM promotions
    WHERE venue = ? AND exhibit = ? AND manifest = ?`, venue, exhibit, manifest);
  if (published && previous.manifest === manifest) {
    ensure(published.publisher === actor.name && published.epoch === previous.epoch &&
      input.expectedEpoch === published.epoch - 1, 409, 'PROMOTION_ALREADY_RECORDED');
    return { ...previous, repeated: true };
  }
  ensure(previous.epoch === input.expectedEpoch, 409, 'CHANNEL_CHANGED', { epoch: previous.epoch });
  const watermark = store.one(`SELECT max(m.serial) AS serial FROM promotions p
    JOIN manifests m ON m.digest = p.manifest WHERE p.venue = ? AND p.exhibit = ?`, venue, exhibit);
  ensure(watermark.serial === null || view.body.serial > watermark.serial, 409, 'SERIAL_DOWNGRADE');
  const next = activate(store, previous, manifest, 'channel_promoted');
  store.run('INSERT INTO promotions VALUES (?, ?, ?, ?, ?, ?)',
    venue, exhibit, next.epoch, manifest, actor.name, at);
  append(store, at, 'channel.promoted', actor.name, exhibit, {
    venue, manifest, epoch: next.epoch, previousManifest: previous.manifest, cancelled: next.cancelled
  });
  return { ...next, repeated: false };
}

function recalculateChannels(store, actor, invalid, reason, at) {
  const affected = store.all('SELECT venue, exhibit, epoch, active_digest FROM channels WHERE active_digest = ?',
    invalid);
  const changed = [];
  for (const row of affected) {
    const fallback = store.one(`SELECT p.manifest FROM promotions p
      JOIN manifests m ON p.manifest = m.digest
      JOIN signing_keys k ON m.signer = k.name
      LEFT JOIN withdrawals w ON w.manifest = p.manifest
      WHERE p.venue = ? AND p.exhibit = ? AND w.manifest IS NULL AND k.disabled_at IS NULL
      ORDER BY p.epoch DESC LIMIT 1`, row.venue, row.exhibit);
    const next = activate(store, {
      venue: row.venue, exhibit: row.exhibit, epoch: row.epoch, manifest: row.active_digest
    }, fallback?.manifest ?? null, reason);
    append(store, at, 'channel.recovered', actor.name, row.exhibit, {
      venue: row.venue, previousManifest: invalid, manifest: next.manifest,
      epoch: next.epoch, cancelled: next.cancelled, cause: reason
    });
    changed.push(next);
  }
  return changed;
}

export function withdraw(store, actor, manifest, input, at) {
  fields(input, ['reason']);
  const reason = text(input.reason, 'reason');
  const view = manifestView(store, manifest);
  if (view.withdrawal) {
    ensure(view.withdrawal.reason === reason, 409, 'WITHDRAWAL_ALREADY_RECORDED');
    return { manifest, withdrawal: view.withdrawal, channels: [], repeated: true };
  }
  store.run('INSERT INTO withdrawals VALUES (?, ?, ?, ?)', manifest, actor.name, reason, at);
  append(store, at, 'manifest.withdrawn', actor.name, manifest, { reason });
  const channels = recalculateChannels(store, actor, manifest, 'manifest_withdrawn', at);
  return { manifest, withdrawal: { reason, at }, channels, repeated: false };
}

export function distrustCuratorKey(store, actor, keyId, input, at) {
  fields(input, ['reason']);
  const reason = text(input.reason, 'reason');
  const key = getSigningKey(store, keyId, 'exhibit');
  if (key.disabled_at !== null) {
    return { keyId, disabledAt: key.disabled_at, channels: [], repeated: true };
  }
  store.run('UPDATE signing_keys SET disabled_at = ? WHERE name = ?', at, keyId);
  append(store, at, 'exhibit-key.disabled', actor.name, keyId, { reason });
  const active = store.all(`SELECT DISTINCT c.active_digest AS manifest FROM channels c
    JOIN manifests m ON m.digest = c.active_digest WHERE m.signer = ?`, keyId);
  const channels = active.flatMap(({ manifest }) =>
    recalculateChannels(store, actor, manifest, 'exhibit_key_disabled', at));
  return { keyId, disabledAt: at, channels, repeated: false };
}
