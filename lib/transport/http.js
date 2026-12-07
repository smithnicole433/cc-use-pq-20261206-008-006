import { createServer } from 'node:http';
import { ensure, RelayError } from '../contract.js';
import { maxArtifactBytes } from '../exhibits/content.js';
import { authenticate } from '../trust/identity.js';

const jsonLimit = 32 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

function bearer(request) {
  const auth = request.headers.authorization;
  return typeof auth === 'string' ? /^Bearer ([A-Za-z0-9_-]+)$/.exec(auth)?.[1] : null;
}

function receive(request, maximum) {
  const advertised = request.headers['content-length'];
  if (advertised !== undefined) {
    ensure(/^\d+$/.test(advertised) && Number(advertised) <= maximum, 413, 'BODY_LIMIT');
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let overLimit = false;
    request.on('data', chunk => {
      total += chunk.length;
      if (total > maximum) {
        overLimit = true;
        chunks.length = 0;
        reject(new RelayError(413, 'BODY_LIMIT'));
      } else if (!overLimit) {
        chunks.push(chunk);
      }
    });
    request.once('end', () => {
      if (!overLimit) resolve(Buffer.concat(chunks, total));
    });
    request.once('error', reject);
    request.once('aborted', () => reject(new RelayError(400, 'REQUEST_ABORTED')));
  });
}

async function parseBody(request, mode) {
  if (!mode) {
    ensure(!request.headers['transfer-encoding'] &&
      (!request.headers['content-length'] || request.headers['content-length'] === '0'),
    400, 'UNEXPECTED_BODY');
    return undefined;
  }
  ensure(request.headers['content-encoding'] === undefined, 415, 'CONTENT_ENCODING_UNSUPPORTED');
  const contentType = request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  const expected = mode === 'bytes' ? 'application/octet-stream' : 'application/json';
  ensure(contentType === expected, 415, 'CONTENT_TYPE_UNSUPPORTED', { expected });
  const received = await receive(request, mode === 'bytes' ? maxArtifactBytes : jsonLimit);
  if (mode === 'bytes') return received;
  try {
    return JSON.parse(utf8.decode(received));
  } catch {
    throw new RelayError(400, 'INVALID_JSON');
  }
}

function sendJson(response, status, body, headers = {}) {
  const encoded = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(encoded),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers
  });
  response.end(encoded);
}

function sendSegment(response, item) {
  const headers = {
    'content-type': 'application/octet-stream',
    'content-length': item.body.length,
    'content-range': 'bytes ' + item.first + '-' + item.last + '/' + item.size,
    'accept-ranges': 'bytes',
    etag: '"' + (item.content ?? item.digest) + '"',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  };
  if (item.content !== undefined) {
    headers['x-excerpt-content'] = '"' + item.content + '"';
    headers['x-excerpt-range'] = 'bytes ' + item.excerptFirst + '-' + item.excerptLast;
  }
  response.writeHead(206, headers);
  response.end(item.body);
}

function requestUrl(target) {
  ensure(typeof target === 'string' && target.startsWith('/v1/') && target.length <= 2048 &&
    !target.includes('#'), 404, 'ROUTE_UNKNOWN');
  const [pathname] = target.split('?', 1);
  ensure(/^\/v1\/[a-z0-9/-]+$/.test(pathname) &&
    pathname.split('/').slice(1).every(Boolean), 404, 'ROUTE_UNKNOWN');
  return new URL(target, 'http://relay.local');
}

function selectRoute(routes, method, path) {
  const candidates = routes.flatMap(route => {
    const match = route.path.exec(path);
    return match ? [{ route, args: match.slice(1) }] : [];
  });
  ensure(candidates.length > 0, 404, 'ROUTE_UNKNOWN');
  const chosen = candidates.find(candidate => candidate.route.method === method);
  ensure(chosen, 405, 'METHOD_NOT_ALLOWED', {
    allowed: [...new Set(candidates.map(candidate => candidate.route.method))]
  });
  return chosen;
}

export function createHttpServer({ store, routes, clock, onUnexpected }) {
  return createServer({
    requestTimeout: 15_000,
    headersTimeout: 10_000,
    keepAliveTimeout: 4_000,
    maxHeaderSize: 8192,
    rejectNonStandardBodyWrites: true
  }, async (request, response) => {
    try {
      const url = requestUrl(request.url);
      const { route, args } = selectRoute(routes, request.method, url.pathname);
      if (!route.query) ensure(url.search === '', 400, 'UNEXPECTED_QUERY');
      const token = bearer(request);
      authenticate(store, token, route.roles);
      const body = await parseBody(request, route.body);
      const result = store.transaction(() => {
        const actor = authenticate(store, token, route.roles);
        return route.handle({ actor, args, body, url, headers: request.headers, at: clock() });
      });
      if (route.segment) sendSegment(response, result);
      else sendJson(response, route.created && !result.repeated ? 201 : 200, result);
    } catch (error) {
      if (request.aborted || response.destroyed) return;
      request.resume();
      if (error instanceof RelayError) {
        const headers = { connection: 'close' };
        if (error.status === 401) headers['www-authenticate'] = 'Bearer realm="gallery-relay"';
        if (error.status === 405) headers.allow = error.detail.allowed.join(', ');
        if (error.status === 416) headers['content-range'] = 'bytes */' + error.detail.size;
        if (error.status === 410 && error.code === 'EXCERPT_UNAVAILABLE') {
          headers['x-excerpt-state'] = error.detail.reason ?? 'unavailable';
        }
        sendJson(response, error.status, { error: error.code, ...error.detail }, headers);
        return;
      }
      if (error.errcode === 5 || error.errcode === 6) {
        sendJson(response, 503, { error: 'STORE_BUSY' }, { 'retry-after': '1', connection: 'close' });
        return;
      }
      onUnexpected(error);
      sendJson(response, 500, { error: 'INTERNAL_ERROR' }, { connection: 'close' });
    }
  });
}
