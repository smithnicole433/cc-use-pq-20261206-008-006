import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { canonical, sha256, signDocument, verifyDocument } from '../lib/trust/signatures.js';
import { fixture, expectError, keys } from './harness.js';

test('canonical signatures survive key ordering and remain purpose-bound', () => {
  const key = keys();
  const a = { x: 1, a: { name: 'ink', b: [1, 2] } };
  const b = { a: { b: [1, 2], name: 'ink' }, x: 1 };
  assert.equal(canonical(a), canonical(b));
  const signature = signDocument(key.privateKey, 'exhibit', a);
  assert.doesNotThrow(() => verifyDocument(key.publicKey, 'exhibit', b, signature));
  assert.throws(() => verifyDocument(key.publicKey, 'receipt', b, signature), /SIGNATURE_MISMATCH/);
  b.a.b.reverse();
  assert.throws(() => verifyDocument(key.publicKey, 'exhibit', b, signature), /SIGNATURE_MISMATCH/);
});

test('wrong artifact hash persists neither bytes nor an audit event', async t => {
  const f = await fixture(t);
  const bytes = Buffer.from('Original wall label');
  const claimed = sha256('Different bytes');
  await expectError(f.client('maker').putArtifact(claimed, bytes), 422, 'ARTIFACT_DIGEST_MISMATCH');
  const item = { slot: 'caption', size: bytes.length, digest: claimed, format: 'text/plain' };
  await expectError(f.draft(1, [item]), 404, 'ARTIFACT_UNKNOWN');
  const uploaded = await f.content(bytes);
  assert.equal(uploaded.result.digest, sha256(bytes));
  assert.equal(uploaded.result.repeated, false);
  const repeated = await f.content(bytes);
  assert.equal(repeated.result.repeated, true);
  assert.equal((await f.audit()).filter(event => event.kind === 'content.ingested').length, 1);
});

test('manifest verifies content size and stores immutable signed serials', async t => {
  const f = await fixture(t);
  const { item } = await f.content('Sixteen gardens');
  await expectError(f.draft(1, [{ ...item, size: item.size + 1 }]), 422, 'MANIFEST_SIZE_MISMATCH');
  await expectError(f.draft(1, [item, item]), 422, 'DUPLICATE_VALUE');
  const first = await f.draft(1, [item]);
  const replay = await f.draft(1, [item]);
  assert.equal(first.repeated, false);
  assert.equal(replay.repeated, true);
  assert.equal(first.digest, replay.digest);
  const second = await f.content('New archival note');
  await expectError(f.draft(1, [second.item]), 409, 'SERIAL_ALREADY_BOUND');
  const stored = await f.request('checker', 'manifests/' + first.digest);
  assert.equal(stored.body.items[0].digest, item.digest);
  assert.equal(stored.decision, null);
  assert.equal((await f.audit()).filter(event => event.kind === 'manifest.submitted').length, 1);
});

test('the curator credential cannot use another studio key or review its own work', async t => {
  const f = await fixture(t);
  await f.operator('guest', 'curator');
  const guest = await f.curator('guest', 'guest-studio');
  const { item } = await f.content('A public caption');
  const view = await f.draft(1, [item], guest);
  await expectError(f.request('maker', 'manifests', 'POST', view.envelope), 403, 'SIGNER_OWNER_MISMATCH');
  await expectError(f.request('guest', 'manifests/' + view.digest + '/review', 'POST',
    { result: 'approved', reason: 'Ready' }), 403, 'ROLE_FORBIDDEN');
  await expectError(f.request('guest', 'manifests', 'POST', {
    body: { ...view.body, serial: 2 }, signature: view.signature
  }), 403, 'SIGNATURE_MISMATCH');
  const sameMaterial = { keyId: 'another-key', curator: 'maker', publicKey: guest.publicKey };
  await expectError(f.request('admin', 'keys', 'POST', sameMaterial), 409, 'KEY_ALREADY_REGISTERED');
  assert.equal((await f.review(view)).decision.result, 'approved');
});

test('rejected review closes an immutable draft and leaves the channel unchanged', async t => {
  const f = await fixture(t);
  const { item } = await f.content('Work pending review');
  const draft = await f.draft(1, [item]);
  await expectError(f.promote(draft, 0), 409, 'APPROVAL_REQUIRED');
  const rejected = await f.review(draft, 'rejected', 'Replace the unverified attribution');
  assert.equal(rejected.decision.result, 'rejected');
  assert.equal(rejected.repeated, false);
  assert.equal((await f.review(draft, 'rejected', 'Replace the unverified attribution')).repeated, true);
  await expectError(f.review(draft), 409, 'REVIEW_ALREADY_FINAL');
  await expectError(f.promote(draft, 0), 409, 'APPROVAL_REQUIRED');
  assert.deepEqual(await f.request('sender', 'channels/north/garden'),
    { venue: 'north', exhibit: 'garden', epoch: 0, manifest: null });
});

test('promotion retry is idempotent and stale concurrent publishers cannot reuse an epoch', async t => {
  const f = await fixture(t);
  const one = await f.content('Wall text edition one');
  const two = await f.content('Wall text edition two');
  const a = await f.draft(1, [one.item]);
  const b = await f.draft(2, [two.item]);
  await f.review(a);
  await f.review(b);
  const [x, y] = await Promise.allSettled([f.promote(a, 0), f.promote(b, 0)]);
  assert.equal([x, y].filter(outcome => outcome.status === 'fulfilled').length, 1);
  const failed = [x, y].find(outcome => outcome.status === 'rejected');
  assert.equal(failed.reason.message, 'CHANNEL_CHANGED');
  const winner = x.status === 'fulfilled' ? a : b;
  assert.deepEqual(await f.promote(winner, 0), {
    venue: 'north', exhibit: 'garden', epoch: 1, manifest: winner.digest, repeated: true
  });
  const audit = (await f.audit()).filter(event => event.kind === 'channel.promoted');
  assert.equal(audit.length, 1);
  assert.equal(audit[0].details.manifest, winner.digest);
});

test('publisher cannot promote a different exhibit or regress the serial watermark', async t => {
  const f = await fixture(t);
  await f.request('admin', 'exhibits', 'POST', { exhibit: 'rivers', label: 'City rivers' });
  await f.channel('north', 'rivers');
  const { item } = await f.content('Exhibit-specific note');
  const first = await f.draft(1, [item]);
  const third = await f.release(3, [item], 0);
  await f.review(first);
  await expectError(f.promote(first, 1), 409, 'SERIAL_DOWNGRADE');
  await expectError(f.promote(third, 0, 'north', 'rivers'), 409, 'WRONG_EXHIBIT');
  assert.equal((await f.request('sender', 'channels/north/rivers')).manifest, null);
  assert.equal((await f.request('sender', 'channels/north/garden')).manifest, third.digest);
});

test('invalid bearer, role, method and content type give different responses', async t => {
  const f = await fixture(t);
  const base = f.address();
  const anonymous = await fetch(base + '/v1/channels/north/garden');
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers.get('www-authenticate'), /Bearer/);
  const wrongMethod = await fetch(base + '/v1/channels/north/garden', { method: 'DELETE' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET');
  const isolated = await f.enroll();
  await expectError(f.request(isolated.name, 'channels/north/garden'), 403, 'ROLE_FORBIDDEN');
  const headers = { authorization: 'Bearer ' + f.tokens.admin, 'content-type': 'application/json' };
  const malformed = await fetch(base + '/v1/operators', { method: 'POST', headers, body: '{' });
  assert.deepEqual(await malformed.json(), { error: 'INVALID_JSON' });
  const wrongType = await fetch(base + '/v1/operators', {
    method: 'POST', headers: { ...headers, 'content-type': 'text/plain' }, body: '{}'
  });
  assert.equal(wrongType.status, 415);
  const huge = await fetch(base + '/v1/operators', {
    method: 'POST', headers, body: randomBytes(40000).toString('hex')
  });
  assert.equal(huge.status, 413);
  assert.equal((await f.request('admin', 'audit/integrity')).sequence, (await f.audit()).length);
});
