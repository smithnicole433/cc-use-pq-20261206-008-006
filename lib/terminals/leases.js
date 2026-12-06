import { randomBytes } from 'node:crypto';
import { ensure, found, hex, id, number } from '../contract.js';
import { eligibleManifest } from '../exhibits/catalog.js';
import { channelState } from '../exhibits/channels.js';
import { verifiedBytes } from '../exhibits/content.js';
import { append } from '../trust/ledger.js';
import { checkCompatibility, terminalProfile } from './inventory.js';

export const maxRangeBytes = 64 * 1024;

function publicOffer(row, view) {
  return {
    lease: row.lease,
    terminal: row.terminal,
    venue: row.venue,
    exhibit: row.exhibit,
    epoch: row.epoch,
    openedAt: row.opened_at,
    expiresAt: row.expires_at,
    manifest: {
      digest: view.digest,
      body: view.body,
      signature: view.signature
    }
  };
}

export function claimOffer(store, actor, exhibit, at, lifetime) {
  const terminal = terminalProfile(store, actor.name);
  const channel = channelState(store, terminal.venue, exhibit);
  ensure(channel.manifest !== null, 409, 'CHANNEL_EMPTY');
  const view = eligibleManifest(store, channel.manifest);
  const bytes = checkCompatibility(terminal, view.body.items);
  const open = store.one(`SELECT * FROM leases WHERE terminal = ? AND exhibit = ? AND disposition = 'open'`,
    terminal.name, exhibit);
  if (open && open.expires_at > at) {
    ensure(open.epoch === channel.epoch && open.manifest === channel.manifest, 500, 'STALE_OPEN_OFFER');
    return { ...publicOffer(open, view), repeated: true };
  }
  if (open) {
    store.run("UPDATE leases SET disposition = 'cancelled', reason = 'expired' WHERE lease = ?", open.lease);
    append(store, at, 'lease.expired', actor.name, open.lease, { venue: terminal.venue, exhibit });
  }
  const lease = randomBytes(32).toString('hex');
  const expiresAt = at + lifetime;
  store.run(`INSERT INTO leases
    (lease, terminal, venue, exhibit, manifest, epoch, opened_at, expires_at, disposition)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
  lease, terminal.name, terminal.venue, exhibit, view.digest, channel.epoch, at, expiresAt);
  append(store, at, 'lease.opened', actor.name, lease, {
    venue: terminal.venue, exhibit, manifest: view.digest, epoch: channel.epoch, bytes, expiresAt
  });
  return { ...publicOffer(getLease(store, terminal.name, lease), view), repeated: false };
}

export function getLease(store, terminal, leaseId) {
  const row = found(store.one('SELECT * FROM leases WHERE lease = ? AND terminal = ?',
    hex(leaseId, 'lease'), terminal), 'LEASE_UNKNOWN');
  return row;
}

export function checkLease(store, row, at) {
  ensure(row.disposition === 'open', 410, 'LEASE_CLOSED', { reason: row.reason ?? row.disposition });
  ensure(row.expires_at > at, 410, 'LEASE_EXPIRED');
  const channel = channelState(store, row.venue, row.exhibit);
  ensure(channel.epoch === row.epoch && channel.manifest === row.manifest, 410, 'LEASE_CHANNEL_CHANGED');
  return row;
}

export function cancelOffer(store, actor, leaseId, at) {
  const row = getLease(store, actor.name, leaseId);
  if (row.disposition === 'cancelled' && row.reason === 'terminal_released') {
    return { lease: leaseId, released: true, repeated: true };
  }
  checkLease(store, row, at);
  store.run("UPDATE leases SET disposition = 'cancelled', reason = 'terminal_released' WHERE lease = ?", leaseId);
  append(store, at, 'lease.released', actor.name, leaseId, {
    venue: row.venue, exhibit: row.exhibit, manifest: row.manifest
  });
  return { lease: leaseId, released: true, repeated: false };
}

function boundedRange(range, size) {
  ensure(typeof range === 'string', 400, 'RANGE_REQUIRED');
  const match = /^bytes=(0|[1-9]\d{0,7})-(0|[1-9]\d{0,7})$/.exec(range);
  ensure(match !== null, 416, 'INVALID_RANGE', { size, maxRangeBytes });
  const first = Number(match[1]);
  const last = Number(match[2]);
  ensure(first <= last && last < size && last - first + 1 <= maxRangeBytes,
    416, 'INVALID_RANGE', { size, maxRangeBytes });
  return { first, last };
}

export function readSegment(store, actor, leaseId, slotName, headers, at) {
  const row = checkLease(store, getLease(store, actor.name, leaseId), at);
  const slot = found(store.one('SELECT * FROM manifest_items WHERE manifest = ? AND slot = ?',
    row.manifest, id(slotName, 'slot')), 'SLOT_UNKNOWN');
  ensure(headers.ifMatch === '"' + slot.digest + '"', 412, 'CONTENT_PIN_REQUIRED');
  const bytes = verifiedBytes(store, slot.digest);
  const { first, last } = boundedRange(headers.range, bytes.length);
  return {
    body: bytes.subarray(first, last + 1),
    digest: slot.digest,
    first, last,
    size: bytes.length
  };
}

export function leaseDuration(value) {
  return number(value, 'leaseMilliseconds', 1000, 15 * 60 * 1000);
}
