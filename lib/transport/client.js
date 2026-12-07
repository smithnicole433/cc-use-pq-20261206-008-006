import { ensure } from '../contract.js';

export class RelayResponseError extends Error {
  constructor(status, body) {
    super(body.error ?? 'UNEXPECTED_HTTP_RESPONSE');
    this.status = status;
    this.body = body;
  }
}

export function relayClient(address, token, { timeout = 10_000 } = {}) {
  const base = new URL(address);
  ensure((base.protocol === 'https:' || (base.protocol === 'http:' && base.hostname === '127.0.0.1')) &&
    base.pathname === '/' && !base.username && !base.password && !base.search && !base.hash,
  422, 'INVALID_RELAY_ADDRESS');
  numberTimeout(timeout);
  async function exchange(path, options = {}) {
    ensure(/^\/v1\/[a-z0-9/-]+(?:\?[a-z0-9=&]+)?$/.test(path), 422, 'INVALID_REQUEST_PATH');
    const headers = new Headers(options.headers);
    headers.set('authorization', 'Bearer ' + token);
    return fetch(new URL(path, base), {
      method: options.method ?? 'GET',
      body: options.body,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeout)
    });
  }
  async function readJson(response) {
    const type = response.headers.get('content-type');
    ensure(type?.startsWith('application/json'), 502, 'RELAY_RESPONSE_FORMAT');
    const data = await response.json();
    if (!response.ok) throw new RelayResponseError(response.status, data);
    return data;
  }
  return {
    async json(path, method = 'GET', body) {
      const options = body === undefined ? { method } : {
        method,
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' }
      };
      return readJson(await exchange(path, options));
    },
    async putArtifact(digest, bytes) {
      return readJson(await exchange('/v1/artifacts/' + digest, {
        method: 'PUT',
        body: bytes,
        headers: { 'content-type': 'application/octet-stream' }
      }));
    },
    async excerptSegment(lease, excerpt, first, last) {
      const etag = '"' + (excerpt.pin ?? excerpt.content) + '"';
      const response = await exchange('/v1/previews/' + lease + '/excerpts/' + excerpt.excerpt, {
        headers: { range: 'bytes=' + first + '-' + last, 'if-match': etag }
      });
      if (!response.ok) await readJson(response);
      const range = 'bytes ' + first + '-' + last + '/' + excerpt.size;
      ensure(response.status === 206 && response.headers.get('etag') === etag &&
        response.headers.get('content-range') === range &&
        response.headers.get('content-type') === 'application/octet-stream' &&
        response.headers.get('content-length') === String(last - first + 1) &&
        response.headers.get('x-excerpt-content') === '"' + excerpt.content + '"' &&
        response.headers.get('x-excerpt-range') === 'bytes ' + excerpt.first + '-' + excerpt.last,
      502, 'RELAY_SEGMENT_BINDING');
      const reader = response.body.getReader();
      const buffer = Buffer.alloc(last - first + 1);
      let written = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          ensure(written + value.length <= buffer.length, 502, 'RELAY_SEGMENT_SIZE');
          buffer.set(value, written);
          written += value.length;
        }
        ensure(written === buffer.length, 502, 'RELAY_SEGMENT_SIZE');
        return buffer;
      } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
      } finally {
        reader.releaseLock();
      }
    },
    async segment(lease, item, first, last) {
      const etag = '"' + item.digest + '"';
      const response = await exchange('/v1/leases/' + lease + '/items/' + item.slot, {
        headers: { range: 'bytes=' + first + '-' + last, 'if-match': etag }
      });
      if (!response.ok) await readJson(response);
      const range = 'bytes ' + first + '-' + last + '/' + item.size;
      ensure(response.status === 206 && response.headers.get('etag') === etag &&
        response.headers.get('content-range') === range &&
        response.headers.get('content-type') === 'application/octet-stream' &&
        response.headers.get('content-length') === String(last - first + 1),
      502, 'RELAY_SEGMENT_BINDING');
      const reader = response.body.getReader();
      const buffer = Buffer.alloc(last - first + 1);
      let written = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          ensure(written + value.length <= buffer.length, 502, 'RELAY_SEGMENT_SIZE');
          buffer.set(value, written);
          written += value.length;
        }
        ensure(written === buffer.length, 502, 'RELAY_SEGMENT_SIZE');
        return buffer;
      } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
      } finally {
        reader.releaseLock();
      }
    }
  };
}

function numberTimeout(timeout) {
  ensure(Number.isSafeInteger(timeout) && timeout >= 1000 && timeout <= 120_000,
    422, 'INVALID_CLIENT_TIMEOUT');
}
