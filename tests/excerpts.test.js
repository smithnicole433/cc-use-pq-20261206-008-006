import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256, signDocument } from '../lib/trust/signatures.js';
import { maxRangeBytes } from '../lib/terminals/leases.js';
import { expectError, fixture } from './harness.js';

const longLecture = Buffer.from(Array.from({ length: 160 }, (_, index) =>
  'Excerpted gallery lecture sentence ' + index + '. ').join(''));

function excerptOf(f, manifest, slot, name, first, last, extra = {}) {
  const body = {
    schema: 1,
    exhibit: 'garden',
    keyId: f.studio.keyId,
    excerpt: name,
    manifest: manifest.digest,
    slot,
    first,
    last,
    content: sha256(longLecture.subarray(first, last + 1)),
    ...extra
  };
  const signature = signDocument(f.studio.privateKey, 'excerpt', body);
  return { body, signature };
}

async function submit(f, envelope) {
  return f.request('maker', 'excerpts', 'POST', envelope);
}

async function releaseLecture(f, { format = 'audio/ogg', slot = 'lecture' } = {}) {
  const lecture = await f.content(longLecture, { slot, format });
  const release = await f.release(1, [lecture.item]);
  return { ...release, item: lecture.item, bytes: lecture.bytes };
}

test('overlapping excerpts are independently reviewed, published and previewed', async t => {
  const f = await fixture(t);
  await f.enroll('screen-a', { formats: ['audio/ogg'] });
  const lecture = await releaseLecture(f);
  const intro = excerptOf(f, lecture, 'lecture', 'intro', 0, 399, { label: 'Introduction' });
  const middle = excerptOf(f, lecture, 'lecture', 'middle', 200, 1_199, {
    authorization: 'Oral history release OH-2026-14'
  });
  const first = await submit(f, intro);
  const second = await submit(f, middle);
  assert.equal(first.repeated, false);
  assert.notEqual(first.digest, second.digest);
  assert.equal(first.content, sha256(longLecture.subarray(0, 400)));
  assert.deepEqual((await f.reviewExcerpt(first, 'approved', 'First excerpt cleared')).decision.result, 'approved');
  assert.equal((await f.reviewExcerpt(second, 'approved', 'Narration consent filed')).decision.result, 'approved');
  assert.equal((await f.request('checker', 'excerpts/' + second.digest)).body.authorization,
    'Oral history release OH-2026-14');
  const published = await f.request('sender', 'channels/north/garden/excerpts', 'POST',
    { excerpt: first.digest });
  assert.equal(published.repeated, false);
  assert.deepEqual(await f.request('sender', 'channels/north/garden/excerpts', 'POST',
    { excerpt: first.digest }), { ...published, repeated: true });
  await f.request('sender', 'channels/north/garden/excerpts', 'POST', { excerpt: second.digest });
  const list = await f.request('auditor', 'channels/north/garden/excerpts');
  assert.deepEqual(list.map(entry => entry.excerpt).sort(), [first.digest, second.digest].sort());
  const lease = await f.request('screen-a', 'previews/garden', 'POST');
  assert.equal(lease.excerpts.length, 2);
  assert.equal(lease.manifest.digest, lecture.digest);
  assert.deepEqual(lease.excerpts.map(entry => entry.first).sort((a, b) => a - b), [0, 200]);
  const token = lease.excerpts.find(entry => entry.excerpt === second.digest);
  assert.equal(token.authorization, 'Oral history release OH-2026-14');
  assert.equal(token.size, longLecture.length);
});

test('preview transfer stays inside approved bounds and cannot leak adjacent audio', async t => {
  const f = await fixture(t);
  const screen = await f.enroll('screen-a', { formats: ['audio/ogg'] });
  const lecture = await releaseLecture(f);
  const excerpt = excerptOf(f, lecture, 'lecture', 'intro', 512, 4_095);
  await f.reviewExcerpt(await submit(f, excerpt));
  await f.request('sender', 'channels/north/garden/excerpts', 'POST', { excerpt: (await submit(f, excerpt)).digest });
  const live = await f.request(screen.name, 'previews/garden', 'POST');
  assert.equal(live.excerpts[0].first, 512);
  assert.equal(live.excerpts[0].last, 4_095);
  assert.equal(live.excerpts[0].content, excerpt.body.content);
  const path = f.address() + '/v1/previews/' + live.lease + '/excerpts/' + live.excerpts[0].excerpt;
  const headers = {
    authorization: 'Bearer ' + f.tokens[screen.name],
    'if-match': '"' + excerpt.body.content + '"',
    range: 'bytes=512-2047'
  };
  const ok = await fetch(path, { headers });
  assert.equal(ok.status, 206);
  assert.equal(ok.headers.get('content-range'), 'bytes 512-2047/' + longLecture.length);
  assert.equal(ok.headers.get('x-excerpt-content'), '"' + excerpt.body.content + '"');
  assert.equal(ok.headers.get('x-excerpt-range'), 'bytes 512-4095');
  assert.deepEqual(Buffer.from(await ok.arrayBuffer()), longLecture.subarray(512, 2048));
  const overlapping = await fetch(path, { headers: { ...headers, range: 'bytes=2560-3071' } });
  assert.equal(overlapping.status, 206);
  assert.deepEqual(Buffer.from(await overlapping.arrayBuffer()), longLecture.subarray(2560, 3072));
  const before = await fetch(path, { headers: { ...headers, range: 'bytes=0-511' } });
  assert.equal(before.status, 416);
  const spilloverOverflow = await fetch(path, { headers: { ...headers, range: 'bytes=4096-4607' } });
  assert.equal(spilloverOverflow.status, 416);
  const clipped = await fetch(path, { headers: { ...headers, range: 'bytes=4095-5000' } });
  assert.equal(clipped.status, 206);
  assert.equal(clipped.headers.get('content-length'), '1');
  assert.deepEqual(Buffer.from(await clipped.arrayBuffer()), longLecture.subarray(4095, 4096));
  const wrongPin = await fetch(path, { headers: { ...headers, 'if-match': '"' + sha256('other') + '"' } });
  assert.equal(wrongPin.status, 412);
});

test('a preview receipt prepares an excerpt without installing the exhibit', async t => {
  const f = await fixture(t);
  const screen = await f.enroll('screen-a', { formats: ['audio/ogg'] });
  const lecture = await releaseLecture(f);
  const excerpt = excerptOf(f, lecture, 'lecture', 'intro', 0, 1_023);
  await f.reviewExcerpt(await submit(f, excerpt));
  await f.request('sender', 'channels/north/garden/excerpts', 'POST', { excerpt: (await submit(f, excerpt)).digest });
  const prepared = await f.agent(screen).preview('garden');
  assert.equal(prepared.excerpts.length, 1);
  assert.equal(prepared.reused, undefined);
  assert.equal(prepared.screen.installed, null);
  assert.equal(prepared.screen.playback.state, 'empty');
  assert.equal(prepared.screen.previews.excerpts[0].state, 'prepared');
  assert.equal((await f.state(screen)).installed, null);
  const playback = await f.agent(screen).previewPlayback('garden');
  assert.equal(playback.excerpts[0].playable !== null, true);
  assert.deepEqual(await readFile(playback.excerpts[0].playable), lecture.bytes.subarray(0, 1_024));
  const second = await f.agent(screen).preview('garden');
  assert.equal(second.excerpts[0].reused, true);
  assert.equal(second.excerpts[0].directory, prepared.excerpts[0].directory);
  assert.equal((await f.audit()).filter(entry => entry.kind === 'preview.prepared').length, 1);
  assert.equal((await f.audit()).filter(entry => entry.kind === 'installation.confirmed').length, 0);
});

test('narrowing or withdrawing an excerpt limits what the terminal may still fetch', async t => {
  const f = await fixture(t);
  const screen = await f.enroll('screen-a', { formats: ['audio/ogg'] });
  const lecture = await releaseLecture(f);
  const excerpt = excerptOf(f, lecture, 'lecture', 'intro', 100, 1_499);
  await f.reviewExcerpt(await submit(f, excerpt));
  const digest = (await submit(f, excerpt)).digest;
  await f.request('sender', 'channels/north/garden/excerpts', 'POST', { excerpt: digest });
  const lease = await f.request(screen.name, 'previews/garden', 'POST');
  const path = f.address() + '/v1/previews/' + lease.lease + '/excerpts/' + digest;
  const headers = {
    authorization: 'Bearer ' + f.tokens[screen.name],
    'if-match': '"' + excerpt.body.content + '"',
    range: 'bytes=100-199'
  };
  assert.equal((await fetch(path, { headers })).status, 206);
  const narrowed = await f.request('sender', 'channels/north/garden/excerpts/' + digest, 'PATCH',
    { first: 300, last: 1_199, expectedFirst: 100, expectedLast: 1_499 });
  assert.equal(narrowed.first, 300);
  assert.equal(narrowed.last, 1_199);
  await expectError(f.request('sender', 'channels/north/garden/excerpts/' + digest, 'PATCH',
    { first: 300, last: 1_199, expectedFirst: 100, expectedLast: 1_499 }), 409, 'EXCERPT_BOUNDS_CHANGED');
  await expectError(f.request('sender', 'channels/north/garden/excerpts/' + digest, 'PATCH',
    { first: 50, last: 1_199 }), 422, 'EXCERPT_BOUNDS_EXCEEDED');
  const stillInside = await fetch(path, { headers: { ...headers, range: 'bytes=900-999' } });
  assert.equal(stillInside.status, 206);
  const noLongerPublic = await fetch(path, { headers: { ...headers, range: 'bytes=100-199' } });
  assert.equal(noLongerPublic.status, 416);
  assert.deepEqual(await noLongerPublic.json(), {
    error: 'INVALID_RANGE', size: longLecture.length, maxRangeBytes, first: 300, last: 1_199
  });
  const stopped = await f.request('sender', 'channels/north/garden/excerpts/' + digest, 'DELETE',
    { reason: 'Rights lapsed for the narration' });
  assert.equal(stopped.repeated, false);
  const afterWithdrawal = await fetch(path, { headers: { ...headers, range: 'bytes=900-999' } });
  assert.equal(afterWithdrawal.status, 410);
  assert.equal(afterWithdrawal.headers.get('x-excerpt-state'), 'excerpt_withdrawn');
  assert.equal((await f.state(screen)).previews.excerpts[0].state, 'stopped');
  assert.equal((await f.state(screen)).previews.excerpts[0].reason, 'excerpt_withdrawn');
});

test('one excerpt authorization does not become permission for another', async t => {
  const f = await fixture(t);
  const lecture = await releaseLecture(f);
  const approved = excerptOf(f, lecture, 'lecture', 'intro', 0, 399);
  const unreviewed = excerptOf(f, lecture, 'lecture', 'outro', 1_200, 1_599);
  const a = await submit(f, approved);
  const b = await submit(f, unreviewed);
  await f.reviewExcerpt(a, 'approved', 'Opening cleared');
  await f.request('sender', 'channels/north/garden/excerpts', 'POST', { excerpt: a.digest });
  await expectError(f.request('sender', 'channels/north/garden/excerpts', 'POST',
    { excerpt: b.digest }), 409, 'APPROVAL_REQUIRED');
  await expectError(f.request('screen-a', 'previews/garden', 'POST'), 401, 'CREDENTIAL_REQUIRED');
  const screen = await f.enroll('screen-a', { formats: ['audio/ogg'] });
  const lease = await f.request(screen.name, 'previews/garden', 'POST');
  assert.deepEqual(lease.excerpts.map(entry => entry.excerpt), [a.digest]);
  const path = f.address() + '/v1/previews/' + lease.lease + '/excerpts/' + b.digest;
  const response = await fetch(path, {
    headers: {
      authorization: 'Bearer ' + f.tokens[screen.name],
      'if-match': '"' + b.body.content + '"',
      range: 'bytes=1200-1599'
    }
  });
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'EXCERPT_UNKNOWN' });
});

test('an ongoing preview survives publishing a new excerpt and reuses cached bytes', async t => {
  const f = await fixture(t);
  const screen = await f.enroll('screen-a', { formats: ['audio/ogg'] });
  const lecture = await releaseLecture(f);
  const intro = excerptOf(f, lecture, 'lecture', 'intro', 0, 1_023);
  const outro = excerptOf(f, lecture, 'lecture', 'outro', 1_024, 2_047);
  await f.reviewExcerpt(await submit(f, intro));
  await f.request('sender', 'channels/north/garden/excerpts', 'POST', { excerpt: (await submit(f, intro)).digest });
  const lease = await f.request(screen.name, 'previews/garden', 'POST');
  assert.equal(lease.excerpts.length, 1);
  const first = await f.client(screen.name).excerptSegment(lease.lease, lease.excerpts[0],
    lease.excerpts[0].first, lease.excerpts[0].last);
  assert.deepEqual(first, lecture.bytes.subarray(0, 1_024));
  const closing = await submit(f, outro);
  await f.reviewExcerpt(closing, 'approved', 'Closing narration cleared');
  await f.request('sender', 'channels/north/garden/excerpts', 'POST', { excerpt: closing.digest });
  const continued = await f.request(screen.name, 'previews/garden', 'POST');
  assert.equal(continued.lease, lease.lease);
  assert.equal(continued.repeated, true);
  assert.equal(continued.excerpts.length, 2);
  const result = await f.agent(screen).preview('garden');
  assert.equal(result.excerpts.length, 2);
  assert.deepEqual(result.excerpts.map(entry => entry.reused), [false, false]);
  const reused = await f.agent(screen).preview('garden');
  assert.deepEqual(reused.excerpts.map(entry => entry.reused), [true, true]);
  assert.equal((await f.audit()).filter(entry => entry.kind === 'preview.opened').length, 1);
});

test('a channel update invalidates previews and requires the new version', async t => {
  const f = await fixture(t);
  const screen = await f.enroll('screen-a', { formats: ['audio/ogg'] });
  const lecture = await releaseLecture(f);
  const intro = excerptOf(f, lecture, 'lecture', 'intro', 0, 1_023);
  await f.reviewExcerpt(await submit(f, intro));
  await f.request('sender', 'channels/north/garden/excerpts', 'POST', { excerpt: (await submit(f, intro)).digest });
  const prepared = await f.agent(screen).preview('garden');
  const other = await f.content(Buffer.alloc(2_048, 9), { slot: 'lecture', format: 'audio/ogg' });
  const next = await f.release(2, [other.item], 1);
  assert.equal((await f.state(screen)).installed, null);
  const screenState = await f.state(screen);
  assert.equal(screenState.previews.excerpts[0].state, 'stale');
  assert.equal(screenState.previews.excerpts[0].reason, 'version_changed');
  const stale = await f.agent(screen).previewPlayback('garden');
  assert.equal(stale.excerpts.length, 1);
  assert.equal(stale.excerpts[0].playable, null);
  assert.equal(stale.excerpts[0].reason, 'version_changed');
  await expectError(f.request('sender', 'channels/north/garden/excerpts', 'POST',
    { excerpt: prepared.excerpts[0].excerpt }), 409, 'VERSION_CHANGED');
  await expectError(f.request(screen.name, 'previews/garden', 'POST'), 409, 'NO_EXCERPTS');
  await expectError(f.client(screen.name).excerptSegment(prepared.lease, prepared.excerpts[0],
    prepared.excerpts[0].first, prepared.excerpts[0].first), 410, 'LEASE_CLOSED');
  assert.equal(next.digest, (await f.state(screen)).offered.manifest);
});

test('excerpt receipts cannot be forged for other terminals, epochs, or arbitrary content', async t => {
  const f = await fixture(t);
  const screen = await f.enroll('screen-a', { formats: ['audio/ogg'] });
  const neighbor = await f.enroll('neighbor', { formats: ['audio/ogg'] });
  const lecture = await releaseLecture(f);
  const excerpt = excerptOf(f, lecture, 'lecture', 'intro', 0, 1_023);
  await f.reviewExcerpt(await submit(f, excerpt));
  await f.request('sender', 'channels/north/garden/excerpts', 'POST', { excerpt: (await submit(f, excerpt)).digest });
  const lease = await f.request(screen.name, 'previews/garden', 'POST');
  const [token] = lease.excerpts;
  const body = {
    schema: 1, terminal: screen.name, keyId: screen.keyId, lease: lease.lease,
    manifest: lease.manifest.digest, epoch: lease.epoch,
    items: [{ excerpt: token.excerpt, content: token.content }]
  };
  const envelope = receiver => ({ body, signature: signDocument(receiver.privateKey, 'preview', body) });
  await expectError(f.request(neighbor.name, 'previews/receipts', 'POST', envelope(neighbor)),
    403, 'TERMINAL_SIGNER_MISMATCH');
  const forged = { ...body, items: [{ excerpt: token.excerpt, content: sha256('wrong bytes') }] };
  await expectError(f.request(screen.name, 'previews/receipts', 'POST',
    { body: forged, signature: signDocument(screen.privateKey, 'preview', forged) }), 422,
  'RECEIPT_CONTENT_MISMATCH');
  for (const field of ['epoch', 'manifest']) {
    const altered = { ...body, [field]: field === 'epoch' ? lease.epoch + 9 : sha256('other manifest') };
    await expectError(f.request(screen.name, 'previews/receipts', 'POST',
      { body: altered, signature: signDocument(screen.privateKey, 'preview', altered) }),
    409, 'RECEIPT_OFFER_MISMATCH');
  }
  const accepted = await f.replayPreview(screen, envelope(screen));
  assert.equal(accepted.receipt.repeated, false);
  assert.equal((await f.state(screen)).installed, null);
  assert.equal((await f.replayPreview(screen, envelope(screen))).receipt.repeated, true);
});

test('terminal rejects excerpt bytes that do not match the signed content', async t => {
  const f = await fixture(t);
  const screen = await f.enroll('screen-a', { formats: ['audio/ogg'] });
  const lecture = await releaseLecture(f);
  const excerpt = excerptOf(f, lecture, 'lecture', 'intro', 1_024, 3_071);
  await f.reviewExcerpt(await submit(f, excerpt));
  await f.request('sender', 'channels/north/garden/excerpts', 'POST', { excerpt: (await submit(f, excerpt)).digest });
  const realClient = f.client(screen.name);
  const broken = {
    ...realClient,
    async excerptSegment(lease, item, first, last) {
      const bytes = await realClient.excerptSegment(lease, item, first, last);
      bytes[0] ^= 1;
      return bytes;
    }
  };
  await expectError(f.agent(screen, [f.studio], broken).preview('garden'), 502, 'LOCAL_EXCERPT_MISMATCH');
  assert.equal((await f.state(screen)).previews.excerpts[0].state, 'unverified');
  const working = f.agent(screen);
  const prepared = await working.preview('garden');
  assert.deepEqual(await readFile(join(prepared.excerpts[0].directory, 'segment.bin')),
    lecture.bytes.subarray(1_024, 3_072));
  const corruption = join(prepared.excerpts[0].directory, 'segment.bin');
  await f.client(screen.name).putArtifact(sha256(''), Buffer.alloc(0)).catch(() => {});
  const { writeFile } = await import('node:fs/promises');
  await writeFile(corruption, Buffer.alloc(2_048, 3));
  assert.equal((await working.previewPlayback('garden')).excerpts[0].playable, null);
  assert.equal((await working.previewPlayback('garden')).excerpts[0].reason, 'local_excerpt_unverified');
});

test('guardian withdrawal stops excerpts everywhere but leaves full packages intact', async t => {
  const f = await fixture(t);
  const screen = await f.enroll('screen-a', { formats: ['audio/ogg', 'text/plain'] });
  const { item } = await f.content(Buffer.from('Private oral history notes'), { slot: 'caption' });
  const caption = await f.content('Full narration transcript', { slot: 'transcript' });
  const lecture = await releaseLecture(f);
  const release = await f.release(2, [lecture.item, caption.item], 1);
  const excerpt = await submit(f, excerptOf(f, release, 'lecture', 'intro', 0, 1_023));
  await f.reviewExcerpt(excerpt);
  await f.request('sender', 'channels/north/garden/excerpts', 'POST', { excerpt: excerpt.digest });
  const installed = await f.agent(screen).install('garden');
  assert.equal(installed.screen.playback.state, 'current');
  const prepared = await f.agent(screen).preview('garden');
  assert.equal(prepared.screen.installed.manifest, release.digest);
  const stopped = await f.request('keeper', 'excerpts/' + excerpt.digest + '/withdraw', 'POST',
    { reason: 'Narrator revoked the oral history license' });
  assert.equal(stopped.publications.length, 1);
  assert.equal(stopped.publications[0].withdrawnAt !== null, true);
  const after = await f.state(screen);
  assert.equal(after.installed.manifest, release.digest);
  assert.equal(after.playback.state, 'current');
  assert.equal(after.previews.excerpts[0].state, 'stopped');
  assert.equal((await f.request('screen-a', 'previews/garden', 'POST')).excerpts.length, 0);
  const paths = (await readdir(join(f.root, screen.name))).sort();
  assert.ok(paths.includes(release.digest));
});

test('excerpt bounds must match the approved article and signed manifest', async t => {
  const f = await fixture(t);
  const lecture = await releaseLecture(f);
  await expectError(submit(f, excerptOf(f, lecture, 'lecture', 'too-far', 0, longLecture.length)),
    422, 'EXCERPT_BOUNDS_EXCEEDED');
  await expectError(submit(f, excerptOf(f, lecture, 'missing', 'no-slot', 0, 9)), 404, 'SLOT_UNKNOWN');
  await expectError(submit(f, excerptOf(f, lecture, 'lecture', 'wrong-content', 0, 99, {
    content: sha256('not the bytes')
  })), 422, 'EXCERPT_CONTENT_MISMATCH');
  const good = excerptOf(f, lecture, 'lecture', 'intro', 0, 99);
  const submitted = await submit(f, good);
  assert.equal(submitted.repeated, false);
  const again = await submit(f, good);
  assert.equal(again.repeated, true);
  assert.equal(again.digest, submitted.digest);
  await expectError(submit(f, excerptOf(f, lecture, 'lecture', 'intro', 0, 98)), 409,
    'EXCERPT_ALREADY_BOUND');
  await expectError(f.request('maker', 'excerpts/' + submitted.digest + '/review', 'POST',
    { result: 'approved', reason: 'Self approval' }), 403, 'ROLE_FORBIDDEN');
  await expectError(f.request('checker', 'excerpts/' + submitted.digest + '/review', 'POST',
    { result: 'maybe', reason: 'Unsure' }), 422, 'INVALID_CHOICE');
  assert.equal((await f.reviewExcerpt(
    { digest: submitted.digest }, 'rejected', 'Range starts mid-sentence')).decision.result, 'rejected');
  await expectError(f.request('sender', 'channels/north/garden/excerpts', 'POST',
    { excerpt: submitted.digest }), 409, 'APPROVAL_REQUIRED');
});

test('tightened public bounds reuse already fetched bytes without contacting the relay', async t => {
  const f = await fixture(t);
  const screen = await f.enroll('screen-a', { formats: ['audio/ogg'] });
  const lecture = await releaseLecture(f);
  const excerpt = await submit(f, excerptOf(f, lecture, 'lecture', 'intro', 0, 4_095));
  await f.reviewExcerpt(excerpt);
  await f.request('sender', 'channels/north/garden/excerpts', 'POST', { excerpt: excerpt.digest });
  const prepared = await f.agent(screen).preview('garden');
  const narrowed = await f.request('sender', 'channels/north/garden/excerpts/' + excerpt.digest, 'PATCH',
    { first: 1_024, last: 3_071, expectedFirst: 0, expectedLast: 4_095 });
  assert.equal(narrowed.first, 1_024);
  const realClient = f.client(screen.name);
  const offline = { ...realClient, async excerptSegment() { throw new Error('Unexpected transfer'); } };
  const again = await f.agent(screen, [f.studio], offline).preview('garden');
  assert.equal(again.excerpts[0].reused, true);
  assert.deepEqual(await readFile(again.excerpts[0].directory + '/segment.bin'),
    lecture.bytes.subarray(1_024, 3_072));
  const playback = await f.agent(screen, [f.studio], offline).previewPlayback('garden');
  assert.deepEqual(await readFile(playback.excerpts[0].playable), lecture.bytes.subarray(1_024, 3_072));
  assert.equal(playback.excerpts[0].first, 1_024);
  assert.equal(playback.excerpts[0].last, 3_071);
});

test('widened bounds are refused so unapproved neighbours never reach a preview', async t => {
  const f = await fixture(t);
  const screen = await f.enroll('screen-a', { formats: ['audio/ogg'] });
  const lecture = await releaseLecture(f);
  const excerpt = await submit(f, excerptOf(f, lecture, 'lecture', 'intro', 1_024, 2_047));
  await f.reviewExcerpt(excerpt);
  await f.request('sender', 'channels/north/garden/excerpts', 'POST', { excerpt: excerpt.digest });
  await expectError(f.request('sender', 'channels/north/garden/excerpts/' + excerpt.digest, 'PATCH',
    { first: 0, last: 2_047 }), 422, 'EXCERPT_BOUNDS_EXCEEDED');
  await expectError(f.request('sender', 'channels/north/garden/excerpts/' + excerpt.digest, 'PATCH',
    { first: 1_024, last: 3_071 }), 422, 'EXCERPT_BOUNDS_EXCEEDED');
  const prepared = await f.agent(screen).preview('garden');
  const path = f.address() + '/v1/previews/' + prepared.lease + '/excerpts/' + excerpt.digest;
  const headers = {
    authorization: 'Bearer ' + f.tokens[screen.name],
    'if-match': '"' + excerpt.body.content + '"',
    range: 'bytes=1024-2047'
  };
  const before = await fetch(path, { headers: { ...headers, range: 'bytes=1000-1023' } });
  assert.equal(before.status, 416);
  const after = await fetch(path, { headers: { ...headers, range: 'bytes=2048-2500' } });
  assert.equal(after.status, 416);
});

test('restart preserves prepared excerpts, publication bounds and withdrawal state', async t => {
  const f = await fixture(t);
  const screen = await f.enroll('screen-a', { formats: ['audio/ogg'] });
  const lecture = await releaseLecture(f);
  const intro = await submit(f, excerptOf(f, lecture, 'lecture', 'intro', 0, 2_047));
  await f.reviewExcerpt(intro);
  await f.request('sender', 'channels/north/garden/excerpts', 'POST', { excerpt: intro.digest });
  const another = await submit(f, excerptOf(f, lecture, 'lecture', 'middle', 2_048, 3_071));
  await f.reviewExcerpt(another);
  await f.request('sender', 'channels/north/garden/excerpts', 'POST', { excerpt: another.digest });
  const before = await f.agent(screen).preview('garden');
  assert.equal(before.excerpts.length, 2);
  const audit = await f.request('auditor', 'audit/integrity');
  await f.reopen();
  const after = await f.state(screen);
  assert.equal(after.installed, null);
  assert.equal(after.previews.excerpts.filter(entry => entry.state === 'prepared').length, 2);
  const fresh = await f.agent(screen).preview('garden');
  assert.deepEqual(fresh.excerpts.map(entry => entry.reused), [true, true]);
  assert.deepEqual(await f.request('auditor', 'audit/integrity'), audit);
  const stopped = await f.request('sender', 'channels/north/garden/excerpts/' + another.digest, 'DELETE',
    { reason: 'Boundary trimmed after reopening' });
  await f.reopen();
  assert.equal((await f.state(screen)).previews.excerpts
    .find(entry => entry.excerpt === another.digest).state, 'stopped');
});

test('an older database migrates forward without losing manifests or installs', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const f = await fixture(t);
  const screen = await f.enroll('screen-a', { formats: ['audio/ogg'] });
  const lecture = await releaseLecture(f);
  await f.agent(screen).install('garden');
  const db = new DatabaseSync(f.location);
  try {
    db.exec('DROP TABLE preview_receipt_items');
    db.exec('DROP TABLE prepared_excerpts');
    db.exec('DROP TABLE preview_receipts');
    db.exec('DROP TABLE preview_items');
    db.exec('DROP TABLE preview_leases');
    db.exec('DROP TABLE excerpt_publications');
    db.exec('DROP TABLE excerpt_decisions');
    db.exec('DROP TABLE excerpts');
    db.exec('PRAGMA user_version = 1');
  } finally {
    db.close();
  }
  await f.reopen();
  assert.equal((await f.state(screen)).installed.manifest, lecture.digest);
  const excerpt = await submit(f, excerptOf(f, lecture, 'lecture', 'intro', 0, 1_023));
  assert.equal(excerpt.repeated, false);
  const listed = await f.request('auditor', 'channels/north/garden/excerpts');
  assert.deepEqual(listed, []);
});

test('suspending a terminal, or an exhibit update, fences previews without disturbing installs', async t => {
  const f = await fixture(t);
  const retiring = await f.enroll('retiring', { formats: ['audio/ogg', 'text/plain'] });
  const active = await f.enroll('active', { formats: ['audio/ogg', 'text/plain'] });
  const note = await f.content('A visible caption', { slot: 'caption' });
  const lecture = await f.content(longLecture, { slot: 'lecture', format: 'audio/ogg' });
  const release = await f.release(1, [note.item, lecture.item]);
  const excerpt = await submit(f, excerptOf(f, release, 'lecture', 'intro', 0, 1_023));
  await f.reviewExcerpt(excerpt);
  await f.request('sender', 'channels/north/garden/excerpts', 'POST', { excerpt: excerpt.digest });
  await f.agent(retiring).install('garden');
  await f.agent(retiring).preview('garden');
  const preview = await f.request(retiring.name, 'previews/garden', 'POST');
  await f.request('admin', 'principals/' + retiring.name + '/suspend', 'POST',
    { reason: 'Terminal moved to repair' });
  await expectError(f.client(retiring.name).excerptSegment(preview.lease, preview.excerpts[0],
    preview.excerpts[0].first, preview.excerpts[0].first), 401, 'CREDENTIAL_INACTIVE');
  const monitored = await f.request('keeper', 'terminals/' + retiring.name + '/screens/garden');
  assert.equal(monitored.installed.manifest, release.digest);
  const prepared = await f.agent(active).preview('garden');
  assert.equal(prepared.excerpts.length, 1);
  assert.equal(prepared.screen.installed, null);
  await f.withdraw(release, 'License expired for this edition');
  const state = await f.state(active);
  assert.equal(state.previews.excerpts[0].state, 'stopped');
  assert.equal(state.previews.excerpts[0].reason, 'manifest_withdrawn');
  assert.equal(state.installed, null);
  assert.equal(state.playback.state, 'empty');
  await expectError(f.request(active.name, 'previews/garden', 'POST'), 409, 'CHANNEL_EMPTY');
});

test('overlapping excerpts with the same bytes keep independent pins and authorization', async t => {
  const f = await fixture(t);
  const screen = await f.enroll('screen-a', { formats: ['audio/ogg'] });
  const lecture = await releaseLecture(f);
  const whole = await submit(f, excerptOf(f, lecture, 'lecture', 'chapter', 0, 2_047, {
    label: 'Chapter one', authorization: 'Narrator deed 2026-31'
  }));
  const part = await submit(f, excerptOf(f, lecture, 'lecture', 'chapter-recap', 0, 1_023, {
    label: 'Recap without narration rights'
  }));
  await f.reviewExcerpt(whole, 'approved', 'Chapter and deed cleared');
  await f.reviewExcerpt(part, 'approved', 'Recap cleared separately');
  await f.request('sender', 'channels/north/garden/excerpts', 'POST', { excerpt: whole.digest });
  await f.request('sender', 'channels/north/garden/excerpts', 'POST', { excerpt: part.digest });
  const before = await f.state(screen);
  assert.equal(before.previews.excerpts.every(entry => entry.state === 'unverified'), true);
  const lease = await f.request(screen.name, 'previews/garden', 'POST');
  assert.equal(lease.excerpts.length, 2);
  assert.deepEqual(lease.excerpts.map(entry => entry.first), [0, 0]);
  assert.deepEqual(lease.excerpts.map(entry => entry.last).sort((a, b) => a - b), [1_023, 2_047]);
  assert.equal(lease.excerpts.find(entry => entry.excerpt === whole.digest).authorization,
    'Narrator deed 2026-31');
  assert.equal(lease.excerpts.find(entry => entry.excerpt === part.digest).authorization, null);
  const prepared = await f.agent(screen).preview('garden');
  assert.equal(prepared.excerpts.length, 2);
  assert.notEqual(prepared.excerpts[0].directory, prepared.excerpts[1].directory);
  const paths = await readdir(join(f.root, screen.name, 'excerpts', lecture.digest));
  assert.equal(paths.filter(name => !name.startsWith('.')).length, 2);
});
