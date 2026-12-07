import { randomBytes } from 'node:crypto';
import { ensure, fields, found, id, oneOf } from '../contract.js';
import { append } from './ledger.js';
import { sha256 } from './signatures.js';

const operatorRoles = ['curator', 'reviewer', 'publisher', 'guardian', 'auditor'];
const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/;

export function bootstrap(store, secret, at) {
  ensure(typeof secret === 'string' && tokenPattern.test(secret), 500, 'INVALID_BOOTSTRAP_SECRET');
  const existing = store.one('SELECT token_hash FROM principals WHERE name = ?', 'admin');
  const tokenHash = sha256(secret);
  if (existing) {
    ensure(existing.token_hash === tokenHash, 500, 'BOOTSTRAP_SECRET_MISMATCH');
    return;
  }
  store.run('INSERT INTO principals (name, role, token_hash) VALUES (?, ?, ?)', 'admin', 'admin', tokenHash);
  append(store, at, 'bootstrap', 'admin', 'admin', { role: 'admin' });
}

export function authenticate(store, bearer, roles) {
  ensure(typeof bearer === 'string' && tokenPattern.test(bearer), 401, 'CREDENTIAL_REQUIRED');
  const subject = store.one('SELECT name, role, disabled_at FROM principals WHERE token_hash = ?',
    sha256(bearer));
  ensure(subject && subject.disabled_at === null, 401, 'CREDENTIAL_INACTIVE');
  ensure(roles.includes(subject.role), 403, 'ROLE_FORBIDDEN');
  return subject;
}

export function issuePrincipal(store, name, role) {
  id(name, 'name');
  ensure(!store.one('SELECT 1 FROM principals WHERE name = ?', name), 409, 'PRINCIPAL_EXISTS');
  const token = randomBytes(32).toString('base64url');
  store.run('INSERT INTO principals (name, role, token_hash) VALUES (?, ?, ?)', name, role, sha256(token));
  return { name, role, token };
}

export function registerOperator(store, actor, data, at) {
  fields(data, ['name', 'role']);
  oneOf(data.role, operatorRoles, 'role');
  const principal = issuePrincipal(store, data.name, data.role);
  append(store, at, 'operator.registered', actor.name, principal.name, { role: principal.role });
  return principal;
}

export function suspendPrincipal(store, actor, name, reason, at) {
  ensure(name !== 'admin', 409, 'CANNOT_SUSPEND_ADMIN');
  const principal = found(store.one('SELECT * FROM principals WHERE name = ?', id(name)),
    'PRINCIPAL_UNKNOWN');
  if (principal.disabled_at !== null) {
    return { name, role: principal.role, suspendedAt: principal.disabled_at, repeated: true };
  }
  store.run('UPDATE principals SET disabled_at = ? WHERE name = ?', at, name);
  if (principal.role === 'terminal') {
    store.run(`UPDATE leases SET disposition = 'cancelled', reason = 'terminal_suspended'
      WHERE terminal = ? AND disposition = 'open'`, name);
    store.run(`UPDATE preview_leases SET disposition = 'cancelled', reason = 'terminal_suspended'
      WHERE terminal = ? AND disposition = 'open'`, name);
  }
  append(store, at, 'principal.suspended', actor.name, name, { role: principal.role, reason });
  return { name, role: principal.role, suspendedAt: at, repeated: false };
}
