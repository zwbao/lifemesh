#!/usr/bin/env node
/**
 * The `dsh-health` executable (`packages/dsh-health-cli/package.json` → bin). Run as-is by Node: the
 * sources use erasable TypeScript only, like every LifeMesh package the dsh Loader imports.
 */
import { run } from './bin.ts';

void run();
