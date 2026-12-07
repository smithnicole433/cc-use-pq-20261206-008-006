import { ensure, fields, found, id, list, number, oneOf, unique } from '../contract.js';
import { formats } from '../exhibits/content.js';
import { issuePrincipal } from '../trust/identity.js';
import { append } from '../trust/ledger.js';
import { canonical, registerKey } from '../trust/signatures.js';

export function enrollTerminal(store, actor, data, at) {
  fields(data, ['terminal', 'venue', 'keyId', 'publicKey', 'formats', 'capacity']);
  const terminal = id(data.terminal, 'terminal');
  const venue = id(data.venue, 'venue');
  found(store.one('SELECT 1 FROM channels WHERE venue = ? LIMIT 1', venue), 'VENUE_UNKNOWN');
  const supported = list(data.formats, 'formats', 1, formats.length).map(
    format => oneOf(format, formats, 'format')
  );
  unique(supported, 'formats');
  const capacity = number(data.capacity, 'capacity', 1, 48 * 1024 * 1024);
  const credential = issuePrincipal(store, terminal, 'terminal');
  registerKey(store, {
    name: data.keyId,
    purpose: 'terminal',
    owner: terminal,
    material: data.publicKey,
    at
  });
  store.run('INSERT INTO terminals VALUES (?, ?, ?, ?, ?, ?)',
    terminal, venue, data.keyId, canonical(supported), capacity, at);
  append(store, at, 'terminal.enrolled', actor.name, terminal, {
    venue, keyId: data.keyId, formats: supported, capacity
  });
  return { terminal, venue, keyId: data.keyId, formats: supported, capacity, token: credential.token };
}

export function terminalProfile(store, name) {
  const row = found(store.one(`SELECT t.*, p.disabled_at FROM terminals t
    JOIN principals p ON p.name = t.name WHERE t.name = ?`, id(name, 'terminal')),
  'TERMINAL_UNKNOWN');
  return {
    name: row.name,
    venue: row.venue,
    keyId: row.signer,
    formats: JSON.parse(row.formats),
    capacity: row.capacity,
    enrolledAt: row.enrolled_at,
    suspendedAt: row.disabled_at
  };
}

export function checkCompatibility(terminal, items) {
  const unsupported = items.filter(item => !terminal.formats.includes(item.format));
  ensure(unsupported.length === 0, 409, 'TERMINAL_FORMAT_UNSUPPORTED',
    { slots: unsupported.map(item => item.slot) });
  const uniqueSizes = new Map(items.map(item => [item.digest, item.size]));
  const total = [...uniqueSizes.values()].reduce((sum, size) => sum + size, 0);
  ensure(total <= terminal.capacity, 409, 'TERMINAL_CAPACITY_EXCEEDED',
    { required: total, available: terminal.capacity });
  return total;
}

export function screenState(store, terminal, exhibit, preview = null) {
  const profile = terminalProfile(store, terminal);
  const channel = found(store.one('SELECT epoch, active_digest FROM channels WHERE venue = ? AND exhibit = ?',
    profile.venue, id(exhibit, 'exhibit')), 'CHANNEL_UNKNOWN');
  const installation = store.one(`SELECT i.epoch, i.manifest, i.lease, r.received_at,
      w.withdrawn_at, k.disabled_at
    FROM installations i
    JOIN receipts r ON r.lease = i.lease
    JOIN manifests m ON m.digest = i.manifest
    JOIN signing_keys k ON k.name = m.signer
    LEFT JOIN withdrawals w ON w.manifest = m.digest
    WHERE i.terminal = ? AND i.exhibit = ?`, terminal, exhibit);
  const installed = installation ? {
    manifest: installation.manifest,
    epoch: installation.epoch,
    lease: installation.lease,
    confirmedAt: installation.received_at
  } : null;
  let playback;
  if (profile.suspendedAt !== null) {
    playback = { state: 'blocked', reason: 'terminal_suspended' };
  } else if (!installation) {
    playback = { state: 'empty', reason: 'installation_missing' };
  } else if (installation.withdrawn_at !== null || installation.disabled_at !== null) {
    playback = {
      state: 'blocked',
      reason: installation.withdrawn_at !== null ? 'manifest_withdrawn' : 'exhibit_key_disabled'
    };
  } else {
    playback = {
      state: installation.manifest === channel.active_digest ? 'current' : 'update_available',
      manifest: installation.manifest
    };
  }
  const result = {
    terminal, venue: profile.venue, exhibit, installed, playback,
    offered: { manifest: channel.active_digest, epoch: channel.epoch }
  };
  if (preview !== null) result.previews = preview;
  return result;
}
