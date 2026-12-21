import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: { cli: 'src/cli.ts', index: 'src/index.ts' },
  format: 'esm',
  platform: 'node',
  target: 'node22',
  dts: false,
  clean: true,
  // The workspace relay and core are TypeScript source and are bundled in together with their runtime dependencies.
  deps: { alwaysBundle: [/^@lifemesh\//, /^@noble\//, /^@scure\//, /^hpke-js$/, /^jose$/, /^hash-wasm$/, /^zod$/, 'ajv', 'ajv-formats', 'hono', '@hono/node-server', 'ws'] },
});
