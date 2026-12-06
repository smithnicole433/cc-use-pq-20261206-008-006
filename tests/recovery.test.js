import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { startRelay } from '../server.js';
import { signedReceipt } from '../lib/terminals/agent.js';
import { expectError, fixture } from './harness.js';

test('ordinary promotion fences an old transfer but keeps a trusted installation playable', async t => {
  const f = await fixture(t);
  const screen = await f.enroll();
  const first = await f.content('Early caption');
  const second = await f.content('Corrected caption');
  const a = await f.release(1, [first.item]);
  const install = await f.agent(screen).install('garden');
  const renewing = await f.claim(screen);
  const obsolete = signedReceipt(renewing, screen.name, screen.keyId, screen.privateKey);
  const b = await f.release(2, [second.item]);
  assert.equal(b.published.cancelled, 1);
  assert.equal((await f.state(screen)).playback.state, 'update_available');
  assert.equal((await f.agent(screen).playback('garden')).screen.installed.manifest, a.digest);
  assert.equal(install.screen.offered.manifest, a.digest);
  await expectError(f.replay(screen, obsolete), 410, 'LEASE_CLOSED');
  await expectError(f.client(screen.name).segment(renewing.lease, first.item, 0, 1), 410, 'LEASE_CLOSED');
  await f.agent(screen).install('garden');
  const current = await f.state(screen);
  assert.equal(current.installed.manifest, b.digest);
  assert.equal(current.playback.state, 'current');
});

test('withdrawal blocks the installed copy, stops transfer and activates a previously published version', async t => {
  const f = await fixture(t);
  const a = await f.enroll('display-a');
  const b = await f.enroll('display-b');
  const shared = await f.content('Reusable public attribution', { slot: 'credit' });
  const revised = await f.content('Special temporary display', { slot: 'story' });
  const stable = await f.release(1, [shared.item]);
  const temporary = await f.release(2, [shared.item, revised.item]);
  const offerA = await f.claim(a);
  const historical = signedReceipt(offerA, a.name, a.keyId, a.privateKey);
  const accepted = await f.replay(a, historical);
  const offerB = await f.claim(b);
  const bad = await f.withdraw(temporary, 'Temporary rights expired');
  assert.equal(bad.channels.length, 1);
  assert.equal(bad.channels[0].cancelled, 1);
  assert.equal(bad.channels[0].manifest, stable.digest);
  assert.equal(bad.channels[0].epoch, 3);
  await expectError(f.client(b.name).segment(offerB.lease, shared.item, 0, 4), 410, 'LEASE_CLOSED');
  assert.equal((await f.state(a)).playback.reason, 'manifest_withdrawn');
  const retry = await f.replay(a, historical);
  assert.equal(retry.receipt.digest, accepted.receipt.digest);
  assert.equal(retry.receipt.repeated, true);
  assert.equal(retry.screen.playback.state, 'blocked');
  const recovered = await f.agent(a).install('garden');
  assert.equal(recovered.screen.installed.manifest, stable.digest);
  assert.equal(recovered.screen.installed.epoch, 3);
  assert.equal(recovered.screen.playback.state, 'current');
  assert.equal((await f.withdraw(temporary, 'Temporary rights expired')).repeated, true);
  await expectError(f.withdraw(temporary, 'Changed reason'), 409, 'WITHDRAWAL_ALREADY_RECORDED');
});

test('key distrust skips all packages by that key while leaving independent venue history usable', async t => {
  const f = await fixture(t);
  await f.channel('south');
  const oldKey = await f.curator('maker', 'archive-studio');
  const { item } = await f.content('Public captions, attribution confirmed');
  const anchor = await f.release(1, [item], 0, oldKey);
  const second = await f.release(2, [item]);
  const third = await f.release(3, [item]);
  await f.promote(second, 0, 'south');
  const north = await f.enroll('north-check');
  const south = await f.enroll('south-check', { venue: 'south' });
  await f.agent(north).install('garden');
  await f.agent(south).install('garden');
  const disabled = await f.request('keeper', 'keys/studio/distrust', 'POST', { reason: 'Key inventory failed' });
  assert.equal(disabled.channels.length, 2);
  assert.equal((await f.state(north)).offered.manifest, anchor.digest);
  assert.equal((await f.state(south)).offered.manifest, null);
  assert.equal((await f.state(north)).playback.reason, 'exhibit_key_disabled');
  assert.equal((await f.state(south)).playback.state, 'blocked');
  await expectError(f.claim(south), 409, 'CHANNEL_EMPTY');
  await expectError(f.promote(third, 1, 'south'), 409, 'MANIFEST_UNTRUSTED');
  const installed = await f.agent(north, [oldKey]).install('garden');
  assert.equal(installed.screen.installed.manifest, anchor.digest);
});

test('terminal suspension fences its current authorization and leaves neighboring deliveries alone', async t => {
  const f = await fixture(t);
  const a = await f.enroll('retiring-screen');
  const b = await f.enroll('still-active');
  const { item } = await f.content('Opening wall text');
  const release = await f.release(1, [item]);
  await f.agent(a).install('garden');
  const leaseA = await f.claim(a);
  const leaseB = await f.claim(b);
  await f.request('admin', 'principals/' + a.name + '/suspend', 'POST', { reason: 'Device moved to repair' });
  await expectError(f.client(a.name).segment(leaseA.lease, item, 0, 1), 401, 'CREDENTIAL_INACTIVE');
  await expectError(f.state(a), 401, 'CREDENTIAL_INACTIVE');
  assert.equal((await f.request('keeper', 'terminals/' + a.name + '/screens/garden')).playback.reason,
    'terminal_suspended');
  assert.equal((await f.client(b.name).segment(leaseB.lease, item, 0, 1)).toString(), 'Op');
  assert.equal((await f.agent(b).install('garden')).screen.installed.manifest, release.digest);
});

test('restart retains receipts and channel decisions, and a changed bootstrap secret cannot reopen the store', async t => {
  const f = await fixture(t);
  const screen = await f.enroll();
  const { item } = await f.content('Permanent text');
  const manifest = await f.release(1, [item]);
  const offer = await f.claim(screen);
  const envelope = signedReceipt(offer, screen.name, screen.keyId, screen.privateKey);
  const before = await f.replay(screen, envelope);
  const ledger = await f.request('auditor', 'audit/integrity');
  await f.stop();
  await expectError(startRelay({ location: f.location, secret: 'X'.repeat(42) }),
    500, 'BOOTSTRAP_SECRET_MISMATCH');
  await f.reopen();
  const after = await f.replay(screen, envelope);
  assert.equal(after.receipt.acceptedAt, before.receipt.acceptedAt);
  assert.equal(after.receipt.repeated, true);
  assert.equal(after.screen.playback.manifest, manifest.digest);
  assert.deepEqual(await f.request('auditor', 'audit/integrity'), ledger);
  const entries = await f.audit();
  assert.equal(entries.at(-1).digest, ledger.digest);
  assert.equal(entries.length, ledger.sequence);
  assert.equal(entries.some(entry => JSON.stringify(entry).includes(f.tokens[screen.name])), false);
});

test('store corruption cannot issue substituted bytes and audit tampering prevents startup', async t => {
  const f = await fixture(t);
  const screen = await f.enroll();
  const { item } = await f.content('Original display');
  await f.release(1, [item]);
  const offer = await f.claim(screen);
  const db = new DatabaseSync(f.location);
  try {
    db.prepare('UPDATE artifacts SET bytes = ? WHERE digest = ?')
      .run(Buffer.alloc(item.size, 2), item.digest);
    await expectError(f.client(screen.name).segment(offer.lease, item, 0, 1), 503, 'STORED_ARTIFACT_CORRUPT');
    assert.equal((await f.state(screen)).installed, null);
    db.prepare('UPDATE ledger SET details = ? WHERE seq = 1').run('{"altered":true}');
    await expectError(f.request('auditor', 'audit/integrity'), 500, 'LEDGER_INTEGRITY');
  } finally {
    db.close();
  }
  await f.stop();
  await expectError(startRelay({ location: f.location, secret: f.secret }), 500, 'LEDGER_INTEGRITY');
});

test('concurrent receipt retries create one accepted installation and one audit event', async t => {
  const f = await fixture(t);
  const screen = await f.enroll();
  const { item } = await f.content('A label ready for both projectors');
  await f.release(1, [item]);
  const lease = await f.claim(screen);
  const envelope = signedReceipt(lease, screen.name, screen.keyId, screen.privateKey);
  const outcomes = await Promise.all([f.replay(screen, envelope), f.replay(screen, envelope)]);
  assert.equal(new Set(outcomes.map(outcome => outcome.receipt.digest)).size, 1);
  assert.equal(outcomes.filter(outcome => outcome.receipt.repeated).length, 1);
  const installed = await f.state(screen);
  assert.equal(installed.installed.lease, lease.lease);
  const matches = (await f.audit()).filter(entry => entry.kind === 'installation.confirmed');
  assert.equal(matches.length, 1);
  assert.equal(matches[0].details.receipt, outcomes[0].receipt.digest);
});

test('review and withdrawal serialize so a withdrawn draft cannot become eligible', async t => {
  const f = await fixture(t);
  const { item } = await f.content('Draft captions for the new display');
  const draft = await f.draft(1, [item]);
  const results = await Promise.allSettled([f.review(draft), f.withdraw(draft)]);
  assert.equal(results[1].status, 'fulfilled');
  if (results[0].status === 'rejected') {
    assert.equal(results[0].reason.message, 'MANIFEST_UNTRUSTED');
    await expectError(f.promote(draft, 0), 409, 'APPROVAL_REQUIRED');
  } else {
    assert.equal(results[0].value.decision.result, 'approved');
    await expectError(f.promote(draft, 0), 409, 'MANIFEST_UNTRUSTED');
  }
  const channel = await f.request('sender', 'channels/north/garden');
  assert.equal(channel.epoch, 0);
  assert.equal(channel.manifest, null);
});

test('audit paging is stable across appends and credentials never appear in entries', async t => {
  const f = await fixture(t);
  const first = await f.request('auditor', 'audit/entries?after=0&limit=3');
  assert.equal(first.entries.length, 3);
  assert.equal(first.next, first.entries.at(-1).seq);
  const newOperator = await f.operator('extra-auditor', 'auditor');
  const remainder = (await f.audit()).filter(event => event.seq > first.next);
  assert.equal(remainder[0].previous, first.entries.at(-1).digest);
  assert.equal(remainder.at(-1).subject, newOperator.name);
  assert.equal(JSON.stringify(remainder).includes(newOperator.token), false);
  await expectError(f.request('maker', 'audit/entries'), 403, 'ROLE_FORBIDDEN');
  await expectError(f.request('auditor', 'audit/entries?after=0&after=3'), 400, 'INVALID_QUERY');
  await expectError(f.request('auditor', 'audit/entries?limit=0'), 422, 'INVALID_INTEGER');
});

test('release withdraws isolated material without revoking shared bytes in another exhibition', async t => {
  const f = await fixture(t);
  await f.request('admin', 'exhibits', 'POST', { exhibit: 'rivers', label: 'River exhibition' });
  await f.channel('north', 'rivers');
  const screen = await f.enroll();
  const shared = await f.content('Independent introductory audio transcript');
  const garden = await f.release(1, [shared.item]);
  const rivers = await f.draft(1, [shared.item], f.studio, 'rivers');
  await f.review(rivers);
  await f.promote(rivers, 0, 'north', 'rivers');
  const oldGarden = await f.claim(screen);
  const validRivers = await f.claim(screen, 'rivers');
  await f.withdraw(garden);
  await expectError(f.client(screen.name).segment(oldGarden.lease, shared.item, 0, 3), 410, 'LEASE_CLOSED');
  assert.deepEqual(await f.client(screen.name).segment(validRivers.lease, shared.item, 0, 3),
    shared.bytes.subarray(0, 4));
  assert.equal((await f.agent(screen).install('rivers')).screen.installed.manifest, rivers.digest);
});
