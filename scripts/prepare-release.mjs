import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Review and explicitly extend this allowlist for a new public release.
// Never recursively copy a workspace, runtime state, private module, or account.
const allowlist = [
  '.dockerignore', '.gitignore', 'LICENSE', 'README.md', 'SECURITY.md',
  'compose.yml', 'core.json', 'package.json',
  'deploy/Dockerfile.control', 'deploy/Dockerfile.nginx', 'deploy/Dockerfile.signaling',
  'deploy/mediamtx.yml', 'deploy/nginx.conf',
  'scripts/local-account.mjs', 'scripts/prepare-core.mjs',
  'scripts/prepare-release.mjs', 'scripts/server-branding.mjs', 'scripts/server-tls-reload.mjs',
  'src/accounts.mjs', 'src/capacity.mjs', 'src/grants.mjs', 'src/mediamtx.mjs', 'src/server.mjs', 'src/signaling-tls-reload.cjs', 'src/webinars.mjs',
  'tests/branding.integration.mjs', 'tests/local-account.test.mjs',
  'tests/static-signaling.integration.cjs', 'tests/tls-reload.integration.cjs',
  'tests/media.integration.mjs', 'tests/streaming.test.mjs', 'tests/capacity.test.mjs', 'tests/webinars.test.mjs',
];
if (process.argv.length !== 4 || !/^\d+\.\d+\.\d+(?:-rc\.\d+)?$/.test(process.argv[3])) {
  throw new Error('Usage: node scripts/prepare-release.mjs /empty-output 0.1.0-rc.5');
}
const root = fileURLToPath(new URL('../', import.meta.url));
const output = resolve(process.argv[2]);
const release = process.argv[3];
const pkg = JSON.parse(await readFile(resolve(root, 'package.json')));
if (pkg.name !== 'videowhisper-server' || pkg.license !== 'GPL-2.0-or-later' || release.split('-')[0] !== pkg.version) {
  throw new Error('Review package version, license and edition');
}
await mkdir(output, { recursive: true, mode: 0o700 });
if (!(await lstat(output)).isDirectory() || (await readdir(output)).length) throw new Error('Use an empty output directory');
const files = {};
for (const name of allowlist) {
  const source = resolve(root, name);
  if (!(await lstat(source)).isFile()) throw new Error(`Not a regular public source file: ${name}`);
  const bytes = await readFile(source);
  const target = resolve(output, name);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes, { flag: 'wx' });
  files[name] = createHash('sha256').update(bytes).digest('hex');
}
await writeFile(resolve(output, 'release-manifest.json'), JSON.stringify({ edition: 'free', release, files }, null, 2) + '\n', { flag: 'wx' });
console.log(`Prepared ${allowlist.length} reviewed Free source files, plus manifest. No publication performed.`);
