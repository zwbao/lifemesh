import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: { cli: 'src/cli.ts' },
  format: 'esm',
  platform: 'node',
  target: 'node22',
  dts: false,
  clean: true,
  deps: { alwaysBundle: [/^@lifemesh\//, /^@noble\//, /^@scure\//, /^jose$/, /^csv-parse/, /^zod$/] },
});
