import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: { index: 'src/index.ts', cli: 'src/cli.ts' },
  format: 'esm',
  platform: 'node',
  target: 'node22',
  dts: false,
  clean: true,
  // The workspace core is TypeScript source that is never published on its own: it and its own runtime
  // dependencies are bundled in. Everything else stays external and is loaded from node_modules.
  deps: { alwaysBundle: [/^@lifemesh\//, /^@noble\//, /^@scure\//, /^@hpke-js$/, /^@divviup\//, /^@cloudflare\//, /^asn1/, /^rfc4648$/, /^quicvarint$/, /^sjcl$/, /^hash-wasm$/, /^zod$/, /^jose$/, /^buffer$/] },
});
