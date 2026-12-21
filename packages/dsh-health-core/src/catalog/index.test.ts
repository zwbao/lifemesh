import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CompactSign } from 'jose';
import { describe, expect, it } from 'vitest';
import { CATALOG_TYPE, checkSuccessor, parseCatalog, verifyCatalog } from './index.ts';

const source = JSON.parse(readFileSync(new URL('../../../../examples/measurements/catalog.json', import.meta.url), 'utf8'));
const released = parseCatalog(source);
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const readerKey = publicKey.export({format:'jwk'}).x!;
const publish = (json: unknown, typ = CATALOG_TYPE) =>
  new CompactSign(Buffer.from(JSON.stringify(json))).setProtectedHeader({alg:'EdDSA',typ}).sign(privateKey);

describe('data-only measurement release contract', () => {
  it('authenticates the envelope before suggesting an upgrade for a future reader', async () => {
    for (const requirement of [{minReader:2},{schema:2}]) {
      const future = await publish({...source,...requirement,definitions:[{type:'new-format'}]});
      await expect(verifyCatalog(future,readerKey)).rejects.toMatchObject({code:'upgrade_required'});
      await expect(verifyCatalog(future + 'x',readerKey)).rejects.toMatchObject({code:'signature'});
    }
    await expect(verifyCatalog(await publish(source,'unrelated'),readerKey)).rejects.toMatchObject({code:'signature'});
  });

  it('rejects unknown commands, duplicate rules and malformed units even with publisher approval', async () => {
    const first = source.definitions[0];
    for (const change of [
      { script:'console.log(1)' }, { exportAllowed:true }, { sources:[first.sources[0],first.sources[0]] },
      { value: {...first.value,allowedUnits:[first.value.unit,'s']} },
    ]) {
      const artifact = await publish({...source,definitions:[{...first,...change}]});
      await expect(verifyCatalog(artifact,readerKey)).rejects.toMatchObject({code:'invalid'});
    }
  });

  it('can skip releases, while forbidding reused ids, omitted withdrawals or a changed physical meaning', () => {
    const next = parseCatalog({...source,version:4,definitions:source.definitions.slice(1),withdrawn:[source.definitions[0].id]});
    expect(()=>checkSuccessor(released,next)).not.toThrow();
    expect(()=>checkSuccessor(next,{...released,version:5})).toThrow();
    expect(()=>checkSuccessor(next,{...next,version:6,withdrawn:[]})).toThrow();
    expect(()=>checkSuccessor(released,{...released,version:7,definitions:released.definitions.map(d=>({...d,method:'new',revision:d.revision+1}))})).toThrow();
  });
});
