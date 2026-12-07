import { createPrivateKey } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { ensure, fields, id, oneOf } from './lib/contract.js';
import { terminalAgent } from './lib/terminals/agent.js';
import { relayClient } from './lib/transport/client.js';
import { newPublicKey } from './lib/trust/signatures.js';

async function main() {
  const [configFile, action, exhibit, ...extra] = process.argv.slice(2);
  ensure(configFile && exhibit && extra.length === 0, 400, 'EXPECTED_CONFIG_ACTION_EXHIBIT');
  oneOf(action, ['install', 'playback', 'preview', 'excerpts'], 'action');
  const config = JSON.parse(await readFile(configFile, 'utf8'));
  fields(config, ['address', 'terminal', 'keyId', 'privateKeyPath', 'root', 'trustedKeys']);
  ensure(config.trustedKeys && typeof config.trustedKeys === 'object' &&
    !Array.isArray(config.trustedKeys), 422, 'INVALID_TRUST_STORE');
  const trustedKeys = new Map();
  for (const [name, value] of Object.entries(config.trustedKeys)) {
    newPublicKey(value);
    trustedKeys.set(id(name, 'keyId'), value);
  }
  const token = process.env.GALLERY_TERMINAL_TOKEN;
  ensure(token && /^[A-Za-z0-9_-]{32,128}$/.test(token), 401, 'CREDENTIAL_REQUIRED');
  const base = dirname(resolve(configFile));
  const privateKey = createPrivateKey(await readFile(resolve(base, config.privateKeyPath)));
  ensure(privateKey.asymmetricKeyType === 'ed25519', 422, 'TERMINAL_KEY_ALGORITHM');
  const agent = terminalAgent({
    client: relayClient(config.address, token),
    terminal: config.terminal,
    keyId: config.keyId,
    privateKey,
    root: resolve(base, config.root),
    trustedKeys
  });
  console.log(JSON.stringify(await agent[action](exhibit), null, 2));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
