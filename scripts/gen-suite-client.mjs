#!/usr/bin/env node
/**
 * Generates the browser half of `@lifemesh/dsh-health-suite` from the UI plugin's bundle.
 *
 * dsh-client-modules discovers a browser half only for packages that are Loader rows, so the suite — the row a
 * profile mounts — has to carry it too. The bundle is the UI's, registered under the suite's module id; this
 * script keeps the two from drifting (the suite's test asserts they match).
 */
import { copyFile, readFile, writeFile } from 'node:fs/promises';

const UI = new URL('../packages/dsh-health-ui/src/client.js', import.meta.url);
const OUT = new URL('../packages/dsh-health-suite/src/client.js', import.meta.url);
const FROM = '"@lifemesh/dsh-health-ui"';
const TO = '"@lifemesh/dsh-health-suite"';

// DSH resolves each plugin's icon relative to its own package root.
await copyFile(new URL('./web/lifemesh.svg', UI), new URL('../icon.svg', OUT));
const source = await readFile(UI, 'utf8');
if (!source.includes(`id: ${FROM}`)) throw new Error(`the UI bundle no longer registers the id ${FROM}`);
const banner = `/**
 * GENERATED from packages/dsh-health-ui/src/client.js by scripts/gen-suite-client.mjs — do not edit.
 * The browser half of @lifemesh/dsh-health-suite is the LifeMesh UI's bundle registered under the suite's id.
 */
`;
await writeFile(OUT, `${banner}${source.replaceAll(FROM, TO)}`);
console.log(`wrote ${OUT.pathname}`);
