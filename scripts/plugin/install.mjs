#!/usr/bin/env node
// Standalone release installer. Read only package metadata for a named profile.
// Do not relay paths, the manifest, environment values or package manager logs.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const id = '@lifemesh/dsh-health-suite';
const release = 'v1.0.0-ux14';
const build = release.split('-')[1].toUpperCase();
const sha = 'c282fa9b5f7045837bd8820a673890aacaae33c015288a4bed17d44fce9b4b99';
const artifact = 'lifemesh-dsh-health-suite-1.0.0-darwin-arm64-' + sha.slice(0, 12) + '.tgz';
const url = 'https://github.com/zwbao/lifemesh/releases/download/' + release + '/' + artifact;
const bundled = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
const profileHome = resolve(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'), 'profiles');
const isFile = file => lstatSync(file, { throwIfNoEntry: false })?.isFile() === true;
const isDirectory = file => lstatSync(file, { throwIfNoEntry: false })?.isDirectory() === true;
const valid = bytes => createHash('sha256').update(bytes).digest('hex') === sha;

function status(dir) {
  const file = join(dir, 'package.json');
  if (!isDirectory(dir) || !isFile(file)) return 'unknown';
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  const bundles = pkg.dsh?.profile?.bundles;
  if (!Array.isArray(bundles)) return 'unknown';
  const n = bundles.filter(name => name === id).length;
  const folder = join(dir, 'node_modules', id);
  const declared = Object.hasOwn(pkg.dependencies ?? {}, id);
  if (!n && !declared && !lstatSync(folder, { throwIfNoEntry: false })) return 'missing';
  if (n !== 1 || !declared || !isFile(join(folder, 'package.json'))) return 'partial';
  const meta = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'));
  const files = ['index.js', 'client.js', 'cordis.patch.yml'];
  if (meta.name !== id || !files.every(f => isFile(join(folder, f)))) return 'partial';
  if (meta.version !== '1.0.0') return 'other';
  if (meta.lifemeshRelease === build) return 'current';
  // Do not replace development links, newer builds or unknown distributions.
  const dep = pkg.dependencies[id];
  if (!isDirectory(folder) || typeof dep !== 'string' ||
      !/^file:.*\/lifemesh-dsh-health-suite-1\.0\.0-darwin-arm64-[a-f0-9]{12}\.tgz$/.test(dep)) return 'other';
  if (meta.lifemeshRelease === undefined) return 'legacy:' + dep;
  if (/^UX[1-9]\d*$/.test(meta.lifemeshRelease) &&
      Number(meta.lifemeshRelease.slice(2)) < Number(build.slice(2))) return 'older:' + dep;
  return 'other';
}

function stop(message) {
  process.exitCode = 1;
  console.error(message);
}

// curl can retry before receiving a body or resume a partial transfer.
// Never concatenate responses in a pipe. Only the pinned bytes may be installed.
function download() {
  const dir = mkdtempSync(join(tmpdir(), 'lm-download-'));
  try {
    const file = join(dir, 'package.tgz');
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = spawnSync('/usr/bin/curl', [
        '-q', '-fsSL', '--proto', '=https', '--proto-redir', '=https',
        '--connect-timeout', '15', '--max-time', '420', '--speed-limit', '4096', '--speed-time', '35',
        '--max-filesize', '40000000', '--continue-at', '-', '--output', file, url,
      ], { stdio:'ignore', timeout:425_000 });
      if (response.status === 0 && isFile(file)) return readFileSync(file);
      if (![6, 7, 16, 18, 28, 35, 52, 55, 56, 92].includes(response.status)) break;
    }
    return null;
  } finally {
    rmSync(dir, { recursive:true, force:true });
  }
}

function main() {
  const { values } = parseArgs({ options: {
    profile: { type: 'string' }, check: { type: 'boolean' }, offline: { type: 'boolean' }, update: {type:'boolean'}
  }});
  if (!values.profile || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(values.profile))
    return stop('Specify one existing DSH profile with --profile <name>.');
  const dir = join(profileHome, values.profile);
  const before = status(dir);
  if (before === 'unknown') return stop('Profile unavailable. Open the intended DSH app once and confirm the profile name.');
  if (before === 'partial') return stop('Incomplete LifeMesh registration. Leave existing files in place and check the DSH plugin manager.');
  if (before === 'current') return console.log('LifeMesh ' + build + ' already registered. No changes made.');
  if (before.startsWith('legacy:')) {
    if (values.check || !values.update) return console.log('LifeMesh already registered. Unknown legacy version. No changes made.');
  } else if (before.startsWith('older:')) {
    if (values.check) return console.log('LifeMesh already registered. Update available: ' + build + '. No changes made.');
    console.log('LifeMesh update available: ' + build + '. Checking package before installation.');
  } else if (before !== 'missing') {
    if (values.check || !values.update) return console.log('LifeMesh already registered. Open LifeMesh in the DSH sidebar to verify. No changes made.');
    return stop('This build cannot be upgraded with this installer. No changes made.');
  } else if (values.update && !values.check) return stop('LifeMesh is not registered in this profile. No changes made.');
  if (values.check) return console.log('LifeMesh is not registered in this profile.');
  if (process.platform !== 'darwin' || process.arch !== 'arm64')
    return stop('No matching binary in this release. See the source build section of INSTALL.md.');

  // DSH stores a file dependency. Keep its verified package in this profile.
  const cache = join(dir, '.lifemesh-packages');
  const dest = join(cache, artifact);
  if (lstatSync(cache, { throwIfNoEntry: false }) && !isDirectory(cache))
    return stop('Unexpected package cache. Installation stopped.');
  if (!isFile(dest)) {
    let bytes;
    if (values.offline) {
      const local = join(import.meta.dirname, artifact);
      if (!isFile(local)) return stop('Place the release package next to install.mjs and retry with --offline.');
      bytes = readFileSync(local);
    } else {
      bytes = download();
      if (!bytes) return stop('Download unavailable. Get the package from the GitHub release and retry with --offline.');
    }
    if (!valid(bytes)) return stop('Package checksum mismatch. Download the official release again.');
    mkdirSync(cache, { recursive:true, mode:0o700 });
    writeFileSync(dest, bytes, { flag:'wx', mode:0o600 });
  }
  if (!isFile(dest) || !valid(readFileSync(dest))) return stop('Package checksum mismatch. Installation stopped.');
  if (status(dir) !== before) return stop('Profile changed. Run --check again.');
  const cli = existsSync(bundled) ? bundled : 'dsh';
  const result = spawnSync(cli, ['plugin', '--profile', values.profile, 'add', '--offline', '--ignore-scripts', dest],
    { cwd:dir, stdio:'ignore', timeout:120_000 });
  if (result.error?.code === 'ENOENT') return stop('DSH CLI unavailable. Use the launcher for this profile as described in INSTALL.md.');
  if (result.status !== 0 || status(dir) !== 'current')
    return stop('DSH could not confirm installation. Run --check before retrying. Do not remove existing data.');
  console.log('LifeMesh registered. Save your work, restart this DSH app and open LifeMesh in the sidebar to verify.');
}

try { main(); } catch { stop('Installation paused. Check the profile name, package and DSH permissions in INSTALL.md.'); }
