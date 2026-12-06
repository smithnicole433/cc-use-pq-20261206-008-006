import { lstat, mkdir, mkdtemp, open, readFile, rename, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ensure, hex } from '../contract.js';
import { canonical, sha256 } from '../trust/signatures.js';
import { maxRangeBytes } from './leases.js';

async function fileExists(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function verifiedFile(path, item) {
  const stat = await fileExists(path);
  return stat?.isFile() && stat.size === item.size && sha256(await readFile(path)) === item.digest;
}

export async function checkPackage(directory, manifest) {
  const record = join(directory, 'manifest.json');
  const encoded = canonical(manifest);
  const stat = await fileExists(record);
  if (!stat?.isFile() || stat.size !== Buffer.byteLength(encoded) ||
      await readFile(record, 'utf8') !== encoded) {
    return false;
  }
  for (const item of contentSet(manifest)) {
    if (!await verifiedFile(join(directory, item.digest), item)) return false;
  }
  return true;
}

function contentSet(manifest) {
  return [...new Map(manifest.body.items.map(item => [item.digest, item])).values()];
}

async function transferFile(client, offer, item, path) {
  const file = await open(path, 'wx', 0o600);
  const hash = createHash('sha256');
  try {
    for (let first = 0; first < item.size; first += maxRangeBytes) {
      const last = Math.min(item.size - 1, first + maxRangeBytes - 1);
      const part = await client.segment(offer.lease, item, first, last);
      ensure(part.length === last - first + 1, 502, 'RELAY_SEGMENT_SIZE');
      hash.update(part);
      let offset = 0;
      while (offset < part.length) {
        const { bytesWritten } = await file.write(part, offset, part.length - offset, first + offset);
        ensure(bytesWritten > 0, 503, 'CACHE_WRITE_FAILED');
        offset += bytesWritten;
      }
    }
    ensure(hash.digest('hex') === item.digest, 502, 'LOCAL_DIGEST_MISMATCH', { slot: item.slot });
    await file.sync();
  } finally {
    await file.close();
  }
}

async function writeRecord(file, manifest) {
  const handle = await open(file, 'wx', 0o600);
  try {
    await handle.writeFile(canonical(manifest));
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectory(path) {
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function cachePackage(client, root, offer) {
  await mkdir(root, { mode: 0o700, recursive: true });
  const directory = join(root, hex(offer.manifest.digest));
  const existing = await fileExists(directory);
  if (existing) {
    ensure(existing.isDirectory() && await checkPackage(directory, offer.manifest),
      409, 'LOCAL_PACKAGE_CORRUPT');
    await syncDirectory(root);
    return { directory, reused: true };
  }
  const stage = await mkdtemp(join(root, '.incoming-'));
  try {
    for (const item of contentSet(offer.manifest)) {
      await transferFile(client, offer, item, join(stage, item.digest));
    }
    await writeRecord(join(stage, 'manifest.json'), offer.manifest);
    await syncDirectory(stage);
    try {
      await rename(stage, directory);
    } catch (error) {
      if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
      ensure(await checkPackage(directory, offer.manifest), 409, 'LOCAL_PACKAGE_CORRUPT');
      await syncDirectory(root);
      return { directory, reused: true };
    }
    await syncDirectory(root);
    return { directory, reused: false };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
