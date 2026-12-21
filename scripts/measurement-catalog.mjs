#!/usr/bin/env node
/** Offline release utility. Only the JWS file and the public JWK x value leave the publisher. */
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { parseCatalog, checkValidity, checkSuccessor, signCatalog, verifyCatalog } from '../packages/dsh-health-core/src/catalog/index.ts';

const [cmd, file, key, target, prior] = process.argv.slice(2);
const read = file => readFileSync(file, 'utf8').trim();
function report(catalog, extra = {}) {
  const { version, channel, minReader, expiresAt, definitions, withdrawn, review } = catalog;
  console.log(JSON.stringify({ version, channel, minReader, expiresAt, definitions: definitions.length,
    withdrawn: withdrawn.length, review: review.reference, ...extra }, null, 2));
}

async function main() {
  if (cmd === 'validate' && file) return report(parseCatalog(JSON.parse(read(file))));
  if (cmd === 'verify' && file && key && target) {
    const catalog = await verifyCatalog(read(file), key);
    checkValidity(catalog, target, new Date());
    return report(catalog, { verified: true });
  }
  if (cmd === 'sign' && file && key && target) {
    const catalog = parseCatalog(JSON.parse(read(file)));
    checkValidity(catalog, catalog.channel, new Date());
    const info = statSync(key);
    if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077))) {
      throw new Error('Use a private key file accessible only to the publisher');
    }
    const signingKey = createPrivateKey(readFileSync(key));
    if (signingKey.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 signing key');
    const publicKey = createPublicKey(signingKey).export({ format: 'jwk' }).x;
    if (prior) checkSuccessor(await verifyCatalog(read(prior), publicKey), catalog);
    else if (catalog.version !== 1) throw new Error('Supply the previous signed release for this channel');
    const signed = await signCatalog(catalog, signingKey);
    await verifyCatalog(signed, publicKey);
    writeFileSync(target, signed, { flag: 'wx', mode: 0o644 });
    return report(catalog, { publicKey });
  }
  throw new Error('Usage: node scripts/measurement-catalog.mjs validate catalog.json | sign catalog.json offline.pem next.jws [previous.jws] | verify next.jws PUBLIC_X CHANNEL');
}
main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Catalog operation failed');
  process.exitCode = 1;
});
