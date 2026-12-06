import { once } from 'node:events';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { number } from './lib/contract.js';
import { openStore } from './lib/store.js';
import { leaseDuration } from './lib/terminals/leases.js';
import { createHttpServer } from './lib/transport/http.js';
import { routes } from './lib/transport/routes.js';
import { bootstrap } from './lib/trust/identity.js';
import { verifyLedger } from './lib/trust/ledger.js';

export async function startRelay({
  location, secret, port = 0, clock = Date.now,
  leaseMilliseconds = 120_000, onUnexpected = error => console.error(error)
}) {
  const lifetime = leaseDuration(leaseMilliseconds);
  const store = openStore(location);
  try {
    store.transaction(() => {
      verifyLedger(store);
      bootstrap(store, secret, clock());
    });
    const server = createHttpServer({ store, routes: routes(store, lifetime), clock, onUnexpected });
    server.listen(number(port, 'port', 0, 65535), '127.0.0.1');
    await once(server, 'listening');
    const address = 'http://127.0.0.1:' + server.address().port;
    let closing;
    return {
      address,
      close() {
        if (!closing) {
          closing = new Promise((done, fail) => server.close(
            error => error ? fail(error) : done()
          )).finally(() => store.close());
        }
        return closing;
      }
    };
  } catch (error) {
    store.close();
    throw error;
  }
}

async function main() {
  const service = await startRelay({
    location: resolve(process.env.GALLERY_DB ?? 'gallery.sqlite'),
    secret: process.env.GALLERY_ADMIN_TOKEN,
    port: Number(process.env.GALLERY_PORT ?? '8080'),
    leaseMilliseconds: Number(process.env.GALLERY_LEASE_MS ?? '120000')
  });
  process.stdout.write(service.address + '\n');
  const stop = () => service.close().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
