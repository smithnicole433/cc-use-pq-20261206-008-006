import assert from 'node:assert/strict';
import test from 'node:test';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { signedReceipt } from '../lib/terminals/agent.js';
import { maxRangeBytes } from '../lib/terminals/leases.js';
import { signDocument } from '../lib/trust/signatures.js';
import { expectError, fixture } from './harness.js';

test('terminal compatibility accounts for complete manifests and shared bytes', async t => {
  const f = await fixture(t);
  const poster = await f.content(Buffer.alloc(48, 7), { slot: 'poster', format: 'image/png' });
  const mirrored = { ...poster.item, slot: 'entry-poster' };
  const release = await f.release(1, [poster.item, mirrored]);
  const small = await f.enroll('tiny', { capacity: 47 });
  const textOnly = await f.enroll('strip', { formats: ['text/plain'] });
  const fit = await f.enroll('wall', { capacity: 48 });
  await expectError(f.claim(small), 409, 'TERMINAL_CAPACITY_EXCEEDED');
  await expectError(f.claim(textOnly), 409, 'TERMINAL_FORMAT_UNSUPPORTED');
  assert.equal((await f.claim(fit)).manifest.digest, release.digest);
  const agent = f.agent(fit);
  const result = await agent.install('garden');
  assert.equal(result.screen.playback.state, 'current');
  const shown = await agent.playback('garden');
  const files = (await readdir(shown.playable)).sort();
  assert.deepEqual(files, [poster.item.digest, 'manifest.json'].sort());
  assert.deepEqual(await readFile(join(shown.playable, poster.item.digest)), poster.bytes);
});

test('bounded segments are served only to their leased terminal and exact slot', async t => {
  const f = await fixture(t);
  const left = await f.enroll('left');
  const right = await f.enroll('right');
  const published = await f.content(Buffer.alloc(maxRangeBytes + 21, 17));
  const other = await f.content('Unreleased labels');
  await f.release(1, [published.item]);
  await f.draft(2, [{ ...other.item, slot: 'draft-slot' }]);
  const lease = await f.claim(left);
  const path = '/v1/leases/' + lease.lease + '/items/caption';
  const fullPath = f.address() + path;
  const etag = '"' + published.item.digest + '"';
  const headers = {
    authorization: 'Bearer ' + f.tokens.left,
    'if-match': etag,
    range: 'bytes=1-8'
  };
  const viewport = await fetch(fullPath, { headers });
  assert.equal(viewport.status, 206);
  assert.equal(viewport.headers.get('cache-control'), 'no-store');
  assert.equal(viewport.headers.get('content-range'), 'bytes 1-8/' + published.item.size);
  assert.deepEqual(Buffer.from(await viewport.arrayBuffer()), published.bytes.subarray(1, 9));
  const over = await fetch(fullPath, { headers: { ...headers, range: 'bytes=0-' + maxRangeBytes } });
  assert.equal(over.status, 416);
  assert.equal(over.headers.get('content-range'), 'bytes */' + published.item.size);
  const mismatched = await fetch(fullPath, { headers: { ...headers, 'if-match': '"' + other.item.digest + '"' } });
  assert.equal(mismatched.status, 412);
  await expectError(f.client(right.name).segment(lease.lease, published.item, 0, 8), 404, 'LEASE_UNKNOWN');
  await expectError(f.client(left.name).segment(lease.lease, { ...other.item, slot: 'draft-slot' }, 0, 1),
    404, 'SLOT_UNKNOWN');
  const suffix = await fetch(fullPath, { headers: { ...headers, range: 'bytes=-7' } });
  assert.equal(suffix.status, 416);
});

test('offers are scoped to venue and issuance is idempotent until release or timeout', async t => {
  const f = await fixture(t, { leaseMilliseconds: 1000 });
  await f.channel('south');
  const north = await f.enroll('north-screen');
  const south = await f.enroll('south-screen', { venue: 'south' });
  const { item } = await f.content('Only the northern hall');
  const release = await f.release(1, [item]);
  await expectError(f.claim(south), 409, 'CHANNEL_EMPTY');
  const [a, b] = await Promise.all([f.claim(north), f.claim(north)]);
  assert.equal(a.lease, b.lease);
  assert.notEqual(a.repeated, b.repeated);
  assert.equal(a.manifest.digest, release.digest);
  const cancelPath = 'leases/' + a.lease;
  assert.equal((await f.request(north.name, cancelPath, 'DELETE')).repeated, false);
  assert.equal((await f.request(north.name, cancelPath, 'DELETE')).repeated, true);
  await expectError(f.client(north.name).segment(a.lease, item, 0, 1), 410, 'LEASE_CLOSED');
  const next = await f.claim(north);
  assert.notEqual(next.lease, a.lease);
  f.advance(1000);
  await expectError(f.client(north.name).segment(next.lease, item, 0, 1), 410, 'LEASE_EXPIRED');
  const reissued = await f.claim(north);
  assert.notEqual(reissued.lease, next.lease);
  assert.equal(reissued.manifest.digest, release.digest);
  const kinds = (await f.audit()).map(entry => entry.kind);
  assert.equal(kinds.filter(kind => kind === 'lease.opened').length, 3);
  assert.equal(kinds.filter(kind => kind === 'lease.expired').length, 1);
});

test('receipt must prove exact inventory, epoch, lease and device-key binding', async t => {
  const f = await fixture(t);
  const screen = await f.enroll();
  const neighbor = await f.enroll('neighbor');
  const a = await f.content('Background', { slot: 'background' });
  const b = await f.content('Attribution', { slot: 'attribution' });
  const release = await f.release(1, [a.item, b.item]);
  const offer = await f.claim(screen);
  const envelope = signedReceipt(offer, screen.name, screen.keyId, screen.privateKey);
  const receipt = (body, key = screen.privateKey) => ({
    body, signature: signDocument(key, 'receipt', body)
  });
  await expectError(f.replay(neighbor, envelope), 403, 'TERMINAL_SIGNER_MISMATCH');
  await expectError(f.replay(screen, receipt(envelope.body, neighbor.privateKey)), 403, 'SIGNATURE_MISMATCH');
  await expectError(f.replay(screen, receipt({ ...envelope.body, epoch: 7 })), 409, 'RECEIPT_OFFER_MISMATCH');
  await expectError(f.replay(screen, receipt({
    ...envelope.body, items: [{ slot: a.item.slot, digest: a.item.digest }]
  })), 422, 'RECEIPT_INVENTORY_MISMATCH');
  await expectError(f.replay(screen, receipt({ ...envelope.body, items: [
    { slot: a.item.slot, digest: b.item.digest },
    { slot: b.item.slot, digest: a.item.digest }
  ] })), 422, 'RECEIPT_INVENTORY_MISMATCH');
  assert.equal((await f.state(screen)).installed, null);
  const ok = await f.replay(screen, envelope);
  assert.equal(ok.screen.installed.manifest, release.digest);
  assert.equal(ok.screen.installed.epoch, offer.epoch);
  assert.equal(ok.receipt.repeated, false);
  const retry = await f.replay(screen, envelope);
  assert.equal(retry.receipt.repeated, true);
  assert.equal(retry.receipt.digest, ok.receipt.digest);
  await expectError(f.replay(screen, receipt({ ...envelope.body, items: [...envelope.body.items].reverse() })),
    409, 'RECEIPT_ALREADY_RECORDED');
  assert.equal((await f.audit()).filter(event => event.kind === 'installation.confirmed').length, 1);
});

test('lost confirmation response can be recovered using the verified package cache', async t => {
  const f = await fixture(t);
  const screen = await f.enroll();
  const { item } = await f.content(Buffer.alloc(maxRangeBytes + 83, 20));
  await f.release(1, [item]);
  const realClient = f.client(screen.name);
  const simulated = {
    segment: realClient.segment,
    async json(path, method, body) {
      if (path === '/v1/receipts') throw new Error('Connection lost before receipt submission');
      return realClient.json(path, method, body);
    }
  };
  await assert.rejects(f.agent(screen, [f.studio], simulated).install('garden'), /Connection lost/);
  assert.equal((await f.state(screen)).installed, null);
  const cached = { ...realClient, segment() { throw new Error('Unexpected second transfer'); } };
  const installed = await f.agent(screen, [f.studio], cached).install('garden');
  assert.equal(installed.cacheReused, true);
  assert.equal(installed.screen.playback.state, 'current');
  assert.equal((await f.audit()).filter(entry => entry.kind === 'lease.opened').length, 1);
  assert.equal((await f.audit()).filter(entry => entry.kind === 'installation.confirmed').length, 1);
});

test('terminal rejects unpinned manifests and corrupted wire data before signing', async t => {
  const f = await fixture(t);
  const screen = await f.enroll();
  const { item } = await f.content('Framed illustration caption');
  await f.release(1, [item]);
  await expectError(f.agent(screen, []).install('garden'), 403, 'SIGNER_NOT_PINNED');
  const realClient = f.client(screen.name);
  const broken = {
    ...realClient,
    async segment(lease, item, first, last) {
      const bytes = await realClient.segment(lease, item, first, last);
      bytes[0] ^= 1;
      return bytes;
    }
  };
  await expectError(f.agent(screen, [f.studio], broken).install('garden'), 502, 'LOCAL_DIGEST_MISMATCH');
  assert.equal((await f.state(screen)).installed, null);
  assert.deepEqual(await readdir(join(f.root, screen.name)), []);
  const working = f.agent(screen);
  await working.install('garden');
  const playback = await working.playback('garden');
  assert.ok(playback.playable);
  await writeFile(join(playback.playable, item.digest), Buffer.alloc(item.size, 1));
  assert.equal((await working.playback('garden')).reason, 'local_package_unverified');
  await expectError(working.install('garden'), 409, 'LOCAL_PACKAGE_CORRUPT');
});
