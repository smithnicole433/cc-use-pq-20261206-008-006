import { createHash, createPublicKey, createPrivateKey, sign, verify } from 'node:crypto';
import { ensure, found, id } from '../contract.js';

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(
      key => JSON.stringify(key) + ':' + canonical(value[key])
    ).join(',') + '}';
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined || (typeof value === 'number' && !Number.isSafeInteger(value))) {
    throw new TypeError('Unsupported value in signed document');
  }
  return encoded;
}

export function decode(value, field, maxBytes) {
  ensure(typeof value === 'string' && value.length > 0 &&
    value.length <= Math.ceil(maxBytes * 4 / 3) && /^[A-Za-z0-9_-]+$/.test(value),
    422, 'INVALID_BASE64URL', { field });
  const bytes = Buffer.from(value, 'base64url');
  ensure(bytes.length <= maxBytes && bytes.toString('base64url') === value,
    422, 'INVALID_BASE64URL', { field });
  return bytes;
}

export function newPublicKey(encoded) {
  const der = decode(encoded, 'publicKey', 64);
  let key;
  try {
    key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch {
    ensure(false, 422, 'INVALID_PUBLIC_KEY');
  }
  ensure(key.asymmetricKeyType === 'ed25519' &&
    key.export({ format: 'der', type: 'spki' }).equals(der), 422, 'INVALID_PUBLIC_KEY');
  return key;
}

function signingBytes(domain, value) {
  return Buffer.from('gallery-relay/v1/' + domain + '\n' + canonical(value));
}

export function signDocument(privateKey, domain, value) {
  const key = typeof privateKey === 'string' ? createPrivateKey(privateKey) : privateKey;
  return sign(null, signingBytes(domain, value), key).toString('base64url');
}

export function verifyDocument(material, domain, value, encoded) {
  const signature = decode(encoded, 'signature', 64);
  const key = newPublicKey(material);
  ensure(signature.length === 64 && verify(null, signingBytes(domain, value), key, signature),
    403, 'SIGNATURE_MISMATCH');
}

export function getSigningKey(store, name, purpose) {
  const key = found(store.one('SELECT * FROM signing_keys WHERE name = ?', id(name, 'keyId')),
    'KEY_UNKNOWN');
  ensure(key.purpose === purpose, 403, 'KEY_PURPOSE_MISMATCH');
  return key;
}

export function registerKey(store, { name, purpose, owner, material, at }) {
  id(name, 'keyId');
  newPublicKey(material);
  ensure(!store.one('SELECT 1 FROM signing_keys WHERE name = ? OR material = ?', name, material),
    409, 'KEY_ALREADY_REGISTERED');
  store.run(`INSERT INTO signing_keys (name, purpose, owner, material, registered_at)
    VALUES (?, ?, ?, ?, ?)`, name, purpose, owner, material, at);
}
