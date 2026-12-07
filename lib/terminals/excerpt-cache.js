import { lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm } from 'node:fs/promises';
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

async function syncDirectory(path) {
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export function excerptRecord(excerpt, name, label, authorization, pin) {
  const record = {
    schema: 1,
    name,
    excerpt: excerpt.excerpt,
    manifest: excerpt.manifest,
    slot: excerpt.slot,
    digest: excerpt.digest,
    size: excerpt.size,
    first: excerpt.first,
    last: excerpt.last,
    content: excerpt.content,
    pin,
    bounds: excerpt.bounds
  };
  if (label !== null) record.label = label;
  if (authorization !== null) record.authorization = authorization;
  return record;
}

function excerptDirectory(root, excerpt) {
  return join(root, 'excerpts', hex(excerpt.manifest), excerpt.excerpt);
}

async function checkExcerptDirectory(directory, record) {
  const encoded = canonical(record);
  const stat = await fileExists(directory);
  if (!stat?.isDirectory()) return null;
  const meta = await fileExists(join(directory, 'excerpt.json'));
  const part = join(directory, 'segment.bin');
  const bytes = await fileExists(part);
  if (!meta?.isFile() || !bytes?.isFile() ||
      meta.size !== Buffer.byteLength(encoded) ||
      await readFile(join(directory, 'excerpt.json'), 'utf8') !== encoded ||
      bytes.size !== record.last - record.first + 1 ||
      sha256(await readFile(part)) !== record.content) {
    // A stale or partial fragment may still cover a tightened window; leave it
    // for reusableFragment, which re-verifies every byte it copies.
    return null;
  }
  return { directory, reused: true };
}

async function writeFileExclusive(file, bytes) {
  const handle = await open(file, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function reusableFragment(root, excerpt, record) {
  const manifestDirectory = join(root, 'excerpts', excerpt.manifest);
  const names = await readdir(manifestDirectory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const name of names) {
    const directory = join(manifestDirectory, name);
    const stat = await fileExists(directory);
    if (!stat?.isDirectory()) continue;
    const meta = await fileExists(join(directory, 'excerpt.json'));
    const part = await fileExists(join(directory, 'segment.bin'));
    if (!meta?.isFile() || !part?.isFile() || meta.size > 32_768) continue;
    let local;
    try {
      local = JSON.parse(await readFile(join(directory, 'excerpt.json'), 'utf8'));
    } catch {
      continue;
    }
    if (local.slot !== record.slot || local.pin !== record.pin ||
        local.manifest !== record.manifest) continue;
    const first = Math.max(record.first, local.first);
    const last = Math.min(record.last, local.last);
    if (first > last || first !== record.first || last !== record.last) continue;
    const bytes = await readFile(join(directory, 'segment.bin'));
    if (typeof local.first !== 'number' || typeof local.last !== 'number' ||
        bytes.length !== local.last - local.first + 1 ||
        sha256(bytes) !== local.content) continue;
    const slice = bytes.subarray(first - local.first, last - local.first + 1);
    if (sha256(slice) !== record.content) continue;
    return { bytes: Buffer.from(slice), source: { directory, first, last } };
  }
  return null;
}

export async function cacheExcerpt(client, root, excerpt, name, label, authorization) {
  await mkdir(join(root, 'excerpts'), { mode: 0o700, recursive: true });
  const record = excerptRecord(excerpt, name, label, authorization, excerpt.pin);
  const directory = excerptDirectory(root, excerpt);
  const existing = await checkExcerptDirectory(directory, record);
  if (existing !== null) return existing;
  const reused = await reusableFragment(root, excerpt, record);
  if (reused !== null) {
    const stage = await mkdtemp(join(root, 'excerpts', '.incoming-'));
    try {
      await writeFileExclusive(join(stage, 'segment.bin'), reused.bytes);
      await writeFileExclusive(join(stage, 'excerpt.json'), canonical(record));
      await syncDirectory(stage);
      await rm(directory, { recursive: true, force: true });
      await rename(stage, directory);
      await syncDirectory(join(root, 'excerpts'));
      return { directory, reused: true, source: reused.source };
    } catch (error) {
      await rm(stage, { recursive: true, force: true });
      throw error;
    }
  }
  const stage = await mkdtemp(join(root, 'excerpts', '.incoming-'));
  try {
    const file = await open(join(stage, 'segment.bin'), 'wx', 0o600);
    const hash = createHash('sha256');
    try {
      for (let first = record.first; first <= record.last; first += maxRangeBytes) {
        const last = Math.min(record.last, first + maxRangeBytes - 1);
        const part = await client.excerptSegment(excerpt.lease, excerpt, first, last);
        ensure(part.length === last - first + 1, 502, 'RELAY_SEGMENT_SIZE');
        hash.update(part);
        let offset = 0;
        while (offset < part.length) {
          const { bytesWritten } = await file.write(part, offset, part.length - offset,
            first - record.first + offset);
          ensure(bytesWritten > 0, 503, 'CACHE_WRITE_FAILED');
          offset += bytesWritten;
        }
      }
      ensure(hash.digest('hex') === record.content, 502, 'LOCAL_EXCERPT_MISMATCH', { excerpt: record.excerpt });
      await file.sync();
    } finally {
      await file.close();
    }
    await mkdir(join(root, 'excerpts', hex(excerpt.manifest)), { recursive: true, mode: 0o700 });
    await writeFileExclusive(join(stage, 'excerpt.json'), canonical(record));
    await syncDirectory(stage);
    await rm(directory, { recursive: true, force: true });
    try {
      await rename(stage, directory);
    } catch (error) {
      if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
      const raced = await checkExcerptDirectory(directory, record);
      ensure(raced !== null, 409, 'LOCAL_EXCERPT_CORRUPT');
      return raced;
    }
    await syncDirectory(join(root, 'excerpts'));
    return { directory, reused: false };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function checkPreparedExcerpt(root, prepared) {
  const directory = join(root, 'excerpts', prepared.manifest, prepared.excerpt);
  const stat = await fileExists(directory);
  if (!stat?.isDirectory()) return null;
  const meta = join(directory, 'excerpt.json');
  const part = join(directory, 'segment.bin');
  const metaStat = await fileExists(meta);
  const partStat = await fileExists(part);
  if (!metaStat?.isFile() || !partStat?.isFile() || metaStat.size > 32_768) return null;
  let record;
  try {
    record = JSON.parse(await readFile(meta, 'utf8'));
  } catch {
    return null;
  }
  if (record.excerpt !== prepared.excerpt || record.pin !== prepared.pin ||
      record.content !== prepared.content ||
      record.first !== prepared.first || record.last !== prepared.last ||
      partStat.size !== record.last - record.first + 1 ||
      sha256(await readFile(part)) !== record.content) {
    return null;
  }
  return {
    directory,
    segment: join(directory, 'segment.bin'),
    record
  };
}
