import { defineConfig } from 'vite';

// A static single-page app: everything the portal needs — signing, HPKE, schema validation — is bundled
// from the workspace packages, so no private key or plaintext ever depends on a server of ours.
export default defineConfig({
  build: { target: 'es2022', outDir: 'dist', sourcemap: false, chunkSizeWarningLimit: 1500 },
  server: { port: 5173 },
  preview: { port: 4173 },
});
