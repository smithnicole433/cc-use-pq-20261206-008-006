import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, expectError } from './harness.js';

let cleanup;
const f = await fixture({ after(callback) { cleanup = callback; } });
try {
  const wall = await f.enroll('gallery-wall');
  const foyer = await f.enroll('gallery-foyer');
  const legacy = await f.content('The city gardens originally opened as a plant nursery.');
  const exhibit = await f.content(Buffer.alloc(100_017, 47), { slot: 'scan', format: 'image/png' });
  const substitute = await f.release(1, [legacy.item]);
  const release = await f.release(2, [legacy.item, exhibit.item]);
  const player = f.agent(wall);
  const installed = await player.install('garden');
  assert.equal(installed.screen.installed.manifest, release.digest);
  const playback = await player.playback('garden');
  assert.deepEqual(await readFile(join(playback.playable, exhibit.item.digest)), exhibit.bytes);
  const pending = await f.claim(foyer);
  await f.client(foyer.name).segment(pending.lease, exhibit.item, 0, 511);
  const recovery = await f.withdraw(release, 'Exhibition authorization ended');
  assert.equal(recovery.channels[0].manifest, substitute.digest);
  await expectError(f.client(foyer.name).segment(pending.lease, exhibit.item, 512, 1023), 410, 'LEASE_CLOSED');
  const blocked = await player.playback('garden');
  assert.equal(blocked.playable, null);
  assert.equal(blocked.screen.playback.reason, 'manifest_withdrawn');
  await f.reopen();
  const restored = await f.agent(wall).install('garden');
  assert.equal(restored.screen.installed.manifest, substitute.digest);
  assert.equal(restored.screen.installed.epoch, recovery.channels[0].epoch);
  const integrity = await f.request('auditor', 'audit/integrity');
  const audit = await f.audit();
  assert.equal(audit.at(-1).digest, integrity.digest);
  assert.equal(audit.at(-1).kind, 'installation.confirmed');
  console.log(JSON.stringify({
    confirmedManifest: release.digest,
    transferAfterWithdrawal: 'lease_closed',
    playbackDuringWithdrawal: blocked.screen.playback.state,
    fallbackManifest: substitute.digest,
    fallbackEpoch: restored.screen.installed.epoch,
    audit: integrity
  }, null, 2));
} finally {
  await cleanup();
}
