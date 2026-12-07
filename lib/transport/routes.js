import { ensure, fields, id, text, urlInteger } from '../contract.js';
import {
  decideManifest, manifestView, registerCuratorKey, registerExhibit, submitManifest
} from '../exhibits/catalog.js';
import { addChannel, channelState, distrustCuratorKey, promote, withdraw } from '../exhibits/channels.js';
import { ingestArtifact } from '../exhibits/content.js';
import {
  adjustExcerpt, decideExcerpt, excerptView, publishExcerpt, submitExcerpt,
  withdrawExcerpt, withdrawExcerptEverywhere, publishedExcerpts, excerptPublications
} from '../exhibits/excerpts.js';
import { enrollTerminal, screenState, terminalProfile } from '../terminals/inventory.js';
import { cancelOffer, claimOffer, readSegment } from '../terminals/leases.js';
import { cancelPreview, claimPreview, confirmPreviews, previewStates, readPreview } from '../terminals/previews.js';
import { confirmInstallation } from '../terminals/receipts.js';
import { registerOperator, suspendPrincipal } from '../trust/identity.js';
import { ledgerPage, verifyLedger } from '../trust/ledger.js';

const monitor = ['admin', 'guardian', 'auditor'];
const management = ['admin', 'curator', 'reviewer', 'publisher', 'guardian', 'auditor'];

function options(url) {
  const result = { after: 0, limit: 50 };
  const seen = new Set();
  for (const [name, value] of url.searchParams) {
    ensure(Object.hasOwn(result, name) && !seen.has(name), 400, 'INVALID_QUERY', { field: name });
    result[name] = urlInteger(value, name);
    seen.add(name);
  }
  return result;
}

export function routes(store, leaseLifetime) {
  return [
    {
      method: 'POST', path: /^\/v1\/operators$/, roles: ['admin'], body: 'json', created: true,
      handle: ({ actor, body, at }) => registerOperator(store, actor, body, at)
    },
    {
      method: 'POST', path: /^\/v1\/principals\/([^/]+)\/suspend$/, roles: ['admin'], body: 'json',
      handle: ({ actor, args: [name], body, at }) => {
        fields(body, ['reason']);
        return suspendPrincipal(store, actor, name, text(body.reason, 'reason'), at);
      }
    },
    {
      method: 'POST', path: /^\/v1\/exhibits$/, roles: ['admin'], body: 'json', created: true,
      handle: ({ actor, body, at }) => registerExhibit(store, actor, body, at)
    },
    {
      method: 'POST', path: /^\/v1\/channels$/, roles: ['admin'], body: 'json', created: true,
      handle: ({ actor, body, at }) => addChannel(store, actor, body, at)
    },
    {
      method: 'GET', path: /^\/v1\/channels\/([^/]+)\/([^/]+)$/, roles: management,
      handle: ({ args: [venue, exhibit] }) => channelState(store, venue, exhibit)
    },
    {
      method: 'POST', path: /^\/v1\/keys$/, roles: ['admin'], body: 'json', created: true,
      handle: ({ actor, body, at }) => registerCuratorKey(store, actor, body, at)
    },
    {
      method: 'POST', path: /^\/v1\/keys\/([^/]+)\/distrust$/, roles: ['guardian'], body: 'json',
      handle: ({ actor, args: [keyId], body, at }) => distrustCuratorKey(store, actor, keyId, body, at)
    },
    {
      method: 'PUT', path: /^\/v1\/artifacts\/([^/]+)$/, roles: ['curator'], body: 'bytes', created: true,
      handle: ({ actor, args: [digest], body, at }) => ingestArtifact(store, actor, digest, body, at)
    },
    {
      method: 'POST', path: /^\/v1\/manifests$/, roles: ['curator'], body: 'json', created: true,
      handle: ({ actor, body, at }) => submitManifest(store, actor, body, at)
    },
    {
      method: 'GET', path: /^\/v1\/manifests\/([^/]+)$/, roles: management,
      handle: ({ args: [digest] }) => manifestView(store, digest)
    },
    {
      method: 'POST', path: /^\/v1\/manifests\/([^/]+)\/review$/, roles: ['reviewer'], body: 'json',
      handle: ({ actor, args: [digest], body, at }) => decideManifest(store, actor, digest, body, at)
    },
    {
      method: 'POST', path: /^\/v1\/channels\/([^/]+)\/([^/]+)\/publish$/,
      roles: ['publisher'], body: 'json',
      handle: ({ actor, args: [venue, exhibit], body, at }) => promote(store, actor, venue, exhibit, body, at)
    },
    {
      method: 'POST', path: /^\/v1\/manifests\/([^/]+)\/withdraw$/, roles: ['guardian'], body: 'json',
      handle: ({ actor, args: [manifest], body, at }) => withdraw(store, actor, manifest, body, at)
    },
    {
      method: 'POST', path: /^\/v1\/excerpts$/, roles: ['curator'], body: 'json', created: true,
      handle: ({ actor, body, at }) => submitExcerpt(store, actor, body, at)
    },
    {
      method: 'GET', path: /^\/v1\/excerpts\/([^/]+)$/, roles: management,
      handle: ({ args: [digest] }) => {
        const view = excerptView(store, digest);
        return { ...view, publications: excerptPublications(store, view.digest) };
      }
    },
    {
      method: 'POST', path: /^\/v1\/excerpts\/([^/]+)\/review$/, roles: ['reviewer'], body: 'json',
      handle: ({ actor, args: [digest], body, at }) => decideExcerpt(store, actor, digest, body, at)
    },
    {
      method: 'POST', path: /^\/v1\/excerpts\/([^/]+)\/withdraw$/, roles: ['guardian'], body: 'json',
      handle: ({ actor, args: [digest], body, at }) => withdrawExcerptEverywhere(store, actor, digest, body, at)
    },
    {
      method: 'GET', path: /^\/v1\/channels\/([^/]+)\/([^/]+)\/excerpts$/, roles: management,
      handle: ({ args: [venue, exhibit] }) => publishedExcerpts(store, id(venue, 'venue'), id(exhibit, 'exhibit'))
    },
    {
      method: 'POST', path: /^\/v1\/channels\/([^/]+)\/([^/]+)\/excerpts$/, roles: ['publisher'],
      body: 'json', created: true,
      handle: ({ actor, args: [venue, exhibit], body, at }) =>
        publishExcerpt(store, actor, id(venue, 'venue'), id(exhibit, 'exhibit'), body, at)
    },
    {
      method: 'PATCH', path: /^\/v1\/channels\/([^/]+)\/([^/]+)\/excerpts\/([^/]+)$/, roles: ['publisher'],
      body: 'json',
      handle: ({ actor, args: [venue, exhibit, digest], body, at }) =>
        adjustExcerpt(store, actor, id(venue, 'venue'), id(exhibit, 'exhibit'), digest, body, at)
    },
    {
      method: 'DELETE', path: /^\/v1\/channels\/([^/]+)\/([^/]+)\/excerpts\/([^/]+)$/, roles: ['publisher'],
      body: 'json',
      handle: ({ actor, args: [venue, exhibit, digest], body, at }) =>
        withdrawExcerpt(store, actor, id(venue, 'venue'), id(exhibit, 'exhibit'), digest, body, at)
    },
    {
      method: 'DELETE', path: /^\/v1\/previews\/([^/]+)$/, roles: ['terminal'],
      handle: ({ actor, args: [lease], at }) => cancelPreview(store, actor, lease, at)
    },
    {
      method: 'GET', path: /^\/v1\/previews\/([^/]+)\/excerpts\/([^/]+)$/, roles: ['terminal'], segment: true,
      handle: ({ actor, args: [lease, excerpt], headers, at }) =>
        readPreview(store, actor, lease, excerpt, { range: headers.range, ifMatch: headers['if-match'] }, at)
    },
    {
      method: 'POST', path: /^\/v1\/previews\/receipts$/, roles: ['terminal'], body: 'json', created: true,
      handle: ({ actor, body, at }) => {
        const result = confirmPreviews(store, actor, body, at);
        return { ...result, repeated: result.receipt.repeated };
      }
    },
    {
      method: 'POST', path: /^\/v1\/previews\/([^/]+)$/, roles: ['terminal'], created: true,
      handle: ({ actor, args: [exhibit], at }) => claimPreview(store, actor, exhibit, at, leaseLifetime)
    },
    {
      method: 'POST', path: /^\/v1\/terminals$/, roles: ['admin'], body: 'json', created: true,
      handle: ({ actor, body, at }) => enrollTerminal(store, actor, body, at)
    },
    {
      method: 'POST', path: /^\/v1\/offers\/([^/]+)$/, roles: ['terminal'], created: true,
      handle: ({ actor, args: [exhibit], at }) => claimOffer(store, actor, exhibit, at, leaseLifetime)
    },
    {
      method: 'DELETE', path: /^\/v1\/leases\/([^/]+)$/, roles: ['terminal'],
      handle: ({ actor, args: [lease], at }) => cancelOffer(store, actor, lease, at)
    },
    {
      method: 'GET', path: /^\/v1\/leases\/([^/]+)\/items\/([^/]+)$/, roles: ['terminal'], segment: true,
      handle: ({ actor, args: [lease, slot], headers, at }) =>
        readSegment(store, actor, lease, slot, { range: headers.range, ifMatch: headers['if-match'] }, at)
    },
    {
      method: 'POST', path: /^\/v1\/receipts$/, roles: ['terminal'], body: 'json', created: true,
      handle: ({ actor, body, at }) => {
        const result = confirmInstallation(store, actor, body, at);
        return { ...result, repeated: result.receipt.repeated };
      }
    },
    {
      method: 'GET', path: /^\/v1\/screens\/([^/]+)$/, roles: ['terminal'],
      handle: ({ actor, args: [exhibit] }) => {
        const profile = terminalProfile(store, actor.name);
        return screenState(store, actor.name, exhibit,
          previewStates(store, actor.name, profile.venue, id(exhibit, 'exhibit')));
      }
    },
    {
      method: 'GET', path: /^\/v1\/terminals\/([^/]+)\/screens\/([^/]+)$/, roles: monitor,
      handle: ({ args: [terminal, exhibit] }) => {
        const profile = terminalProfile(store, terminal);
        return screenState(store, terminal, exhibit,
          previewStates(store, terminal, profile.venue, id(exhibit, 'exhibit')));
      }
    },
    {
      method: 'GET', path: /^\/v1\/audit\/entries$/, roles: ['admin', 'auditor'], query: true,
      handle: ({ url }) => {
        const { after, limit } = options(url);
        return ledgerPage(store, after, limit);
      }
    },
    {
      method: 'GET', path: /^\/v1\/audit\/integrity$/, roles: ['admin', 'auditor'],
      handle: () => verifyLedger(store)
    }
  ];
}
