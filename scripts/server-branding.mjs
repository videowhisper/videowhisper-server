import { createHash } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pin = JSON.parse(await readFile(new URL('../core.json', import.meta.url), 'utf8'));
const sha256 = content => createHash('sha256').update(content).digest('hex');

// Rename the distribution's public status label, not the standalone WebRTC core.
// Keep its version, endpoints, field names, features, and auth contract unchanged.
export function serverBranding(manifestBytes, source) {
  if (sha256(manifestBytes) !== pin.manifestSha256) throw new Error('Unexpected public core manifest');
  const expected = JSON.parse(manifestBytes).files['server.js'];
  if (!Buffer.isBuffer(source) || sha256(source) !== expected) throw new Error('Unexpected public core server.js');
  const original = '"server": "VideoWhisper WebRTC",';
  const replacement = '"server": "VideoWhisper Server",';
  const text = source.toString('utf8');
  const at = text.indexOf(original);
  if (at < 0 || text.indexOf(original, at + original.length) !== -1) throw new Error('Review status branding for this signaling core');
  const branded = Buffer.from(text.slice(0, at) + replacement + text.slice(at + original.length));
  const manifest = { integration: 'server-status-branding-v1', upstream: pin, files: { 'server.js': sha256(branded) } };
  return new Map([
    ['server.js', branded],
    ['branding-runtime-manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n')],
  ]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw new Error('Usage: node server-branding.mjs /verified-core');
  const core = resolve(process.argv[2]);
  for (const name of ['free-source-manifest.json', 'server.js']) {
    if (!(await lstat(resolve(core, name))).isFile()) throw new Error(`Expected a regular core file: ${name}`);
  }
  const modified = serverBranding(await readFile(resolve(core, 'free-source-manifest.json')), await readFile(resolve(core, 'server.js')));
  // Refuse to overwrite an existing provenance marker or a previously patched core.
  await writeFile(resolve(core, 'branding-runtime-manifest.json'), modified.get('branding-runtime-manifest.json'), { flag: 'wx' });
  await writeFile(resolve(core, 'server.js'), modified.get('server.js'), { flag: 'w' });
  console.log('Integrated VideoWhisper Server status branding in the verified core.');
}
