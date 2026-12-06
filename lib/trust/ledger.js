import { ensure, number } from '../contract.js';
import { canonical, sha256 } from './signatures.js';

const origin = '0'.repeat(64);
const columns = 'seq, at, kind, actor, subject, details, previous, digest';

function binding(entry) {
  return sha256(canonical({
    seq: entry.seq,
    at: entry.at,
    kind: entry.kind,
    actor: entry.actor,
    subject: entry.subject,
    details: entry.details,
    previous: entry.previous
  }));
}

export function append(store, at, kind, actor, subject, details) {
  const last = store.one('SELECT seq, digest FROM ledger ORDER BY seq DESC LIMIT 1');
  const entry = {
    seq: (last?.seq ?? 0) + 1,
    at,
    kind,
    actor,
    subject,
    details: canonical(details),
    previous: last?.digest ?? origin
  };
  const digest = binding(entry);
  store.run(`INSERT INTO ledger (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    entry.seq, at, kind, actor, subject, entry.details, entry.previous, digest);
  return { sequence: entry.seq, digest };
}

export function verifyLedger(store) {
  let sequence = 0;
  let digest = origin;
  const pageSize = 256;
  for (;;) {
    const page = store.all(`SELECT ${columns} FROM ledger WHERE seq > ? ORDER BY seq LIMIT ?`,
      sequence, pageSize);
    for (const entry of page) {
      ensure(entry.seq === sequence + 1 && entry.previous === digest && entry.digest === binding(entry),
        500, 'LEDGER_INTEGRITY', { sequence: entry.seq });
      sequence = entry.seq;
      digest = entry.digest;
    }
    if (page.length < pageSize) return { sequence, digest };
  }
}

export function ledgerPage(store, after, limit) {
  number(after, 'after');
  number(limit, 'limit', 1, 100);
  const page = store.all(`SELECT ${columns} FROM ledger WHERE seq > ? ORDER BY seq LIMIT ?`,
    after, limit + 1);
  const entries = page.slice(0, limit).map(row => ({ ...row, details: JSON.parse(row.details) }));
  return { entries, next: page.length > limit ? entries.at(-1).seq : null };
}
