import { mkdir, mkdtemp, readFile, rm, writeFile, symlink } from 'node:fs/promises';
import os from 'node:os';
import { createServer, createConnection } from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { dataPaths, runIsolated } from '@lifemesh/dsh-health-core/host';
import { ScriptSandbox } from './sandbox.ts';
import { confinedIsolation, interpreterReadDirs } from '@lifemesh/dsh-health-core/host/confine';

let root: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'lm-sbx-'));
  await writeFile(path.join(root, 'secret.txt'), 'top secret');
});
afterAll(async () => { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

it('blocks network, reads outside the run dir and writes outside out/', async () => {
  const paths = dataPaths(root);
  const runDir = path.join(paths.researchRuns, 'run-1');
  const sandboxOptions = { pythonPath: process.env.LIFEMESH_SIDECAR_PYTHON ?? 'python3' };
  const server = createServer(socket => socket.destroy());
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  try {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing loopback control');
  await new Promise<void>((resolve, reject) => {
    const client = createConnection(address.port, '127.0.0.1', () => { client.destroy(); resolve(); });
    client.once('error', reject);
  });
  expect(await readFile(path.join(root, 'secret.txt'), 'utf8')).toBe('top secret');
  const script = `
import json, os, sys
report = {}
try:
    import socket
    with socket.create_connection(('127.0.0.1', ${address.port}), timeout=3): report['network'] = 'reachable'
except OSError as exc:
    import errno
    report['network'] = errno.errorcode.get(exc.errno)
for p in [${JSON.stringify(path.join(root, 'secret.txt'))}, 'input', 'out']:
    try:
        os.listdir(p) if os.path.isdir(p) else open(p, 'rb').read(); report[p] = 'readable'
    except Exception as exc:
        report[p] = 'blocked: ' + type(exc).__name__
try:
    open('input/x.txt', 'w').write('x'); report['write_input'] = 'ok'
except Exception as exc:
    import errno
    report['write_input'] = errno.errorcode.get(exc.errno)
import numpy as np
report['numpy'] = np.__version__
report['sum'] = float(np.arange(10).sum())
json.dump(report, open('out/result.json', 'w'))
`;
  // The audit would (rightly) refuse this probe, so the OS-level confinement is exercised directly.
  const outputDir = path.join(runDir, 'out');
  await mkdir(outputDir, { recursive: true });
  await mkdir(path.join(runDir, 'input'), { recursive: true });
  await writeFile(path.join(runDir, 'script.py'), script);
  const result = await runIsolated(undefined, { argv: [sandboxOptions.pythonPath!, '-I', 'script.py'], cwd: runDir, outputDir, env: { TMPDIR: outputDir }, timeoutMs: 60_000, isolation: confinedIsolation({ runDir, outputDir, dataDir: paths.root, researchRoot: paths.researchRuns, readDirs: interpreterReadDirs(sandboxOptions.pythonPath!) }) });
  const outputs = JSON.parse(await readFile(path.join(outputDir, 'result.json'), 'utf8')) as Record<string, string>;
  expect(result.exitCode).toBe(0);
  expect(result.networkVerified).toBe(true);
  expect(result.fileEnforcement).not.toBe('none');
  expect(outputs['network']).toMatch(result.network.backend === 'seatbelt' ? /^(EPERM|EACCES)$/ : /^(EPERM|EACCES|ENETUNREACH|ECONNREFUSED|EHOSTUNREACH)$/);
  expect(outputs[path.join(root, 'secret.txt')]).toMatch(result.network.backend === 'seatbelt' ? /^blocked: PermissionError$/ : /^blocked: (PermissionError|FileNotFoundError)$/);
  expect(outputs['input']).toBe('readable');
  expect(outputs['out']).toBe('readable');
  expect(outputs['write_input']).toMatch(/^(EPERM|EACCES|EROFS)$/);
  expect(outputs['sum']).toBe(45);
  expect(outputs['numpy']).toMatch(/^\d+\.\d+/);
  } finally { server.close(); }
});

it('refuses to run a script that opens a socket', async () => {
  const paths = dataPaths(root);
  const sandbox = new ScriptSandbox({ pythonPath: 'python3' }, undefined, { dataDir: paths.root, researchRoot: paths.researchRuns });
  const result = await sandbox.run({ script: "import socket\ns = socket.socket()\n", runDir: path.join(paths.researchRuns, 'run-2') });
  expect(result.ok).toBe(false);
  expect(result.error).toMatch(/blocked by the audit/);
  expect(result.audit.violations[0]!.rule).toBe('unregistered_or_cancelled');
});

const pythonPath = process.env.LIFEMESH_SIDECAR_PYTHON;
const script = "import json\njson.dump({'value': 1}, open('out/result.json', 'w'))";
const limits = () => ({ dataDir: root, researchRoot: path.join(root,'runs') });

it('does not downgrade a failed AST audit to a regex pass or let a request grant script authority', async () => {
  const trusted = [script];
  const sandbox = new ScriptSandbox({ trustedScripts: trusted, pythonPath }, { call: async () => { throw new Error('offline'); } } as never, limits());
  trusted.push('print(1)');
  for (const code of [script, 'print(1)']) {
    const result = await sandbox.run({ script: code, runDir: root });
    expect(result.ok).toBe(false);
    expect(result.audit.violations[0]?.rule).toBe(code === script ? 'audit_unavailable' : 'unregistered_or_cancelled');
    expect(result.fileEnforcement).toBe('none');
  }
});

it.skipIf(!pythonPath)('rejects stale, linked, oversized, malformed and unverified results without accepting partial data', async () => {
  const sidecar = { call: async () => ({ok:true, violations:[], imports:['json']}) } as never;
  for (const scenario of ['old','link','large','depth','array','network','file','valid']) {
    const runDir = await mkdtemp(path.join(root, 'test-'));
    await mkdir(path.join(runDir, 'input'));
    await mkdir(path.join(runDir, 'out'));
    await writeFile(path.join(runDir, 'input', 'data.json'), '{"x":1}');
    if (scenario === 'old') await writeFile(path.join(runDir,'out','result.json'), '{"old":1}');
    let started = false;
    const sandbox = new ScriptSandbox({ trustedScripts: [script], pythonPath, maxOutputBytes: 256, run: async ({outputDir, isolation}) => {
      started = true;
      const file = path.join(outputDir, 'result.json');
      if (scenario === 'link') await symlink(path.join(runDir,'input','data.json'), file);
      else await writeFile(file, scenario === 'large' ? JSON.stringify({x:'x'.repeat(300)}) : scenario === 'array' ? '[1]' :
        scenario === 'depth' ? '{"x":' + '['.repeat(40) + '0' + ']'.repeat(40) + '}' : '{"value":1}');
      return { exitCode:0, signal:null, stderr:'', stdout:'', stdoutTruncated:false, stderrTruncated:false,
        timedOut:false, memoryExceeded:false, durationMs:1, network:isolation, networkVerified:scenario !== 'network',
        fileEnforcement:scenario === 'file' ? 'none' : 'partial', argv:[] };
    } }, sidecar, limits());
    const result = await sandbox.run({script, runDir});
    expect(started).toBe(scenario !== 'old');
    expect(result.ok, scenario).toBe(scenario === 'valid');
    expect(result.outputs).toEqual(scenario === 'valid' ? {value:1} : {});
  }
});
