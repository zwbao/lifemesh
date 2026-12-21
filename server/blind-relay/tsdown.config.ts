import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: { index: 'src/index.ts', cli: 'src/cli.ts' },
  format: 'esm',
  platform: 'node',
  target: 'node22',
  dts: false,
  clean: true,
  // The workspace core is TypeScript source that is never published on its own: it and its own runtime
  // dependencies are bundled in (pnpm would not resolve them from this package's node_modules otherwise).
  // Everything else — hono, ws, pg, ajv, the AWS SDK — stays external and is loaded from node_modules.
  deps: { alwaysBundle: [/^@lifemesh\//, /^@noble\//, /^@scure\//, /^hpke-js$/, /^jose$/, /^hash-wasm$/, /^zod$/] },
  // `src/cli.ts` starts with its own shebang, which rolldown keeps at the top of the bundle.
});
