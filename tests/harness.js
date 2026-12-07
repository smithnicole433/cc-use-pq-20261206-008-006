import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startRelay } from '../server.js';
import { terminalAgent } from '../lib/terminals/agent.js';
import { relayClient } from '../lib/transport/client.js';
import { sha256, signDocument } from '../lib/trust/signatures.js';

export function keys() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey, publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') };
}

export function expectError(promise, status, code) {
  return assert.rejects(promise, error => {
    assert.equal(error.status, status);
    assert.equal(error.message, code);
    return true;
  });
}

export async function fixture(t, { leaseMilliseconds = 15_000 } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'gallery-relay-'));
  const location = join(root, 'relay.sqlite');
  const secret = randomBytes(32).toString('base64url');
  const tokens = { admin: secret };
  const unexpected = [];
  let now = 1_800_000_000_000;
  let running;
  const start = async () => {
    running = await startRelay({
      location, secret, leaseMilliseconds, clock: () => now,
      onUnexpected: error => unexpected.push(error)
    });
  };
  const close = async () => {
    await running?.close();
    await rm(root, { recursive: true, force: true });
  };
  t.after(async () => {
    await close();
    assert.deepEqual(unexpected, []);
  });
  await start();
  const client = person => relayClient(running.address, tokens[person]);
  const request = (person, path, method, body) => client(person).json('/v1/' + path, method, body);
  const operator = async (name, role) => {
    const result = await request('admin', 'operators', 'POST', { name, role });
    tokens[name] = result.token;
    return result;
  };
  for (const [name, role] of [['maker', 'curator'], ['checker', 'reviewer'], ['sender', 'publisher'],
    ['keeper', 'guardian'], ['auditor', 'auditor']]) {
    await operator(name, role);
  }
  await request('admin', 'exhibits', 'POST', { exhibit: 'garden', label: 'City gardens' });
  const channel = (venue = 'north', exhibit = 'garden') =>
    request('admin', 'channels', 'POST', { venue, exhibit });
  await channel();
  const curator = async (name = 'maker', keyId = 'studio') => {
    const key = keys();
    await request('admin', 'keys', 'POST', { curator: name, keyId, publicKey: key.publicKey });
    return { ...key, keyId, name };
  };
  const studio = await curator();
  const enroll = async (name = 'screen-a', {
    venue = 'north', formats = ['text/plain', 'image/png'], capacity = 500_000
  } = {}) => {
    const key = keys();
    const keyId = name + '-key';
    const result = await request('admin', 'terminals', 'POST', {
      terminal: name, publicKey: key.publicKey, keyId, venue, formats, capacity
    });
    tokens[name] = result.token;
    return { ...key, name, keyId, result };
  };
  const content = async (label, {
    format = 'text/plain', slot = 'caption', uploader = 'maker'
  } = {}) => {
    const bytes = Buffer.isBuffer(label) ? label : Buffer.from(label);
    const digest = sha256(bytes);
    const result = await client(uploader).putArtifact(digest, bytes);
    return { bytes, item: { slot, digest, size: bytes.length, format }, result };
  };
  const draft = async (serial, items, signer = studio, exhibit = 'garden') => {
    const body = { schema: 1, exhibit, keyId: signer.keyId, serial, items };
    const signature = signDocument(signer.privateKey, 'exhibit', body);
    const view = await request(signer.name, 'manifests', 'POST', { body, signature });
    return { ...view, envelope: { body, signature } };
  };
  const review = (manifest, result = 'approved', reason = 'Cleared for exhibition') =>
    request('checker', 'manifests/' + manifest.digest + '/review', 'POST', { result, reason });
  const promote = (manifest, expectedEpoch, venue = 'north', exhibit = 'garden') =>
    request('sender', 'channels/' + venue + '/' + exhibit + '/publish', 'POST',
      { manifest: manifest.digest, expectedEpoch });
  const withdraw = (manifest, reason = 'Permission withdrawn') =>
    request('keeper', 'manifests/' + manifest.digest + '/withdraw', 'POST', { reason });
  const release = async (serial, items, epoch = serial - 1, signer = studio, venue = 'north') => {
    const manifest = await draft(serial, items, signer);
    await review(manifest);
    const published = await promote(manifest, epoch, venue);
    return { ...manifest, published };
  };
  const claim = (screen, exhibit = 'garden') => request(screen.name, 'offers/' + exhibit, 'POST');
  const state = (screen, exhibit = 'garden') => request(screen.name, 'screens/' + exhibit);
  const agent = (screen, trusted = [studio], transport = client(screen.name)) => terminalAgent({
    terminal: screen.name, keyId: screen.keyId, privateKey: screen.privateKey,
    trustedKeys: new Map(trusted.map(key => [key.keyId, key.publicKey])),
    root: join(root, screen.name), client: transport, clock: () => now
  });
  const replay = (screen, envelope) => request(screen.name, 'receipts', 'POST', envelope);
  const replayPreview = (screen, envelope) => request(screen.name, 'previews/receipts', 'POST', envelope);
  const reviewExcerpt = (excerpt, result = 'approved', reason = 'Excerpt cleared') =>
    request('checker', 'excerpts/' + excerpt.digest + '/review', 'POST', { result, reason });
  const audit = async () => {
    const result = [];
    let after = 0;
    do {
      const page = await request('auditor', 'audit/entries?after=' + after + '&limit=7');
      result.push(...page.entries);
      after = page.next;
    } while (after !== null);
    return result;
  };
  return {
    location, root, tokens, secret, request, client, content, operator, channel, curator,
    enroll, studio, draft, review, promote, withdraw, release, claim, state, agent, replay,
    replayPreview, reviewExcerpt, audit,
    advance: delta => { now += delta; },
    address: () => running.address,
    stop: () => running.close(),
    async reopen() {
      await running.close();
      await start();
    }
  };
}
