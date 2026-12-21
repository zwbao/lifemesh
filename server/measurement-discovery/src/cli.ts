#!/usr/bin/env node
import { serve } from '@hono/node-server';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { checkVocabulary, signVocabulary } from '@lifemesh/dsh-health-core/catalog/discovery';
import { Counter, DEFAULT_THRESHOLD, collector, loadVocabulary, validateThreshold } from './collector.ts';
import { loadBase } from './consensus.ts';
import { retrieve } from './research.ts';
import { keyId, read, signingKey, write } from './files.ts';
const usage = `lifemesh-discovery
  vocabulary vocabulary.json author.pem vocabulary.jws
  serve
  statistics
  references marker-id
  publish publisher.pem [--watch]
See docs/discovery/README.md for each role's public pins and paths.`;
const print = (data: unknown) => console.log(JSON.stringify(data, null, 2));
const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error('Missing ' + name);
  return value;
};
const channel = process.env.LIFEMESH_CATALOG_CHANNEL ?? 'stable';
const vocab = () => loadVocabulary(read(env('LIFEMESH_DISCOVERY_VOCABULARY')), env('LIFEMESH_DISCOVERY_PUBLIC_KEY'), channel);
const baseFile = () => env('LIFEMESH_CATALOG_FILE');
const base = () => loadBase(read(baseFile()), env('LIFEMESH_CATALOG_PUBLIC_KEY'), channel);
const json = (file: string) => JSON.parse(read(file)) as unknown;

async function run() {
  const { values, positionals: [cmd, ...args] } = parseArgs({
    allowPositionals: true, options: { watch: { type: 'boolean' } },
  });
  if (!cmd || cmd === 'help') return console.log(usage);
  if (values.watch && cmd !== 'publish') throw new Error(usage);
  const [a = '', b = '', c = ''] = args;
  if (cmd === 'vocabulary' && args.length === 3) {
    const key = signingKey(b);
    const signed = await signVocabulary(json(a), key);
    const loaded = await loadVocabulary(signed, keyId(key), channel);
    checkVocabulary(loaded.body, channel, new Date());
    write(c, signed, 0o644);
    return print({ version: loaded.body.version, publicKey: keyId(key), channel, digest: loaded.digest });
  }
  if (cmd === 'serve' && !args.length) {
    const v = await vocab();
    const port = Number(process.env.LIFEMESH_DISCOVERY_PORT ?? '8098');
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');
    const db = new Counter(env('LIFEMESH_DISCOVERY_DB'));
    if (v.body.peers) await base();
    const app = collector(db, v, () => new Date(), v.body.peers ? base : undefined);
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port }, info =>
      console.log(JSON.stringify({ origin: 'http://127.0.0.1:' + info.port, channel, version: v.body.version })));
    const prune = setInterval(() => db.prune(new Date()), 3600_000);
    const quit = () => { clearInterval(prune); server.close(() => db.close()); };
    process.once('SIGTERM', quit);
    process.once('SIGINT', quit);
    return;
  }
  if (cmd === 'references' && args.length === 1) {
    const marker = (await vocab()).body.markers.find(m => m.id===a);
    if (!marker) throw new Error('Expected a public marker id from the signed vocabulary');
    return print(await retrieve(marker));
  }
  if (cmd === 'statistics' && !args.length) {
    const threshold = validateThreshold(Number(process.env.LIFEMESH_DISCOVERY_THRESHOLD ?? DEFAULT_THRESHOLD));
    const db = new Counter(env('LIFEMESH_DISCOVERY_DB'));
    try { print(db.eligible(await vocab(),new Date(),threshold)); } finally { db.close(); }
    return;
  }
  if (cmd === 'publish' && args.length === 1) {
    const key = signingKey(a);
    const db = new Counter(env('LIFEMESH_DISCOVERY_DB'));
    const cancel = new AbortController();
    process.once('SIGINT', () => cancel.abort());
    process.once('SIGTERM', () => cancel.abort());
    try {
      do {
        try {
          const result = await db.peers.advance(await vocab(),await base(),key,baseFile(),new Date(),()=>new Date());
          if (!values.watch || result.applied) print(result);
        } catch (e) {
          if (!values.watch || !(e instanceof Error) || !['new_receipts','stale_inputs'].includes(e.message)) throw e;
        }
        if (values.watch) await delay(15000,undefined,{signal:cancel.signal}).catch(() => {});
      } while (values.watch && !cancel.signal.aborted);
    } finally { db.close(); }
    return;
  }
  throw new Error(usage);
}

run().catch(e => {
  console.error(e instanceof Error && e.name !== 'ZodError' ? e.message : 'Invalid discovery document');
  process.exitCode = 1;
});
