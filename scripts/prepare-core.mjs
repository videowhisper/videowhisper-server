import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const pin = JSON.parse(await readFile(new URL('../core.json', import.meta.url), 'utf8'));
if (!/^[a-f0-9]{40}$/.test(pin.commit) || !/^[a-f0-9]{64}$/.test(pin.manifestSha256))
  throw new Error('Invalid core pin');

const digest = data => createHash('sha256').update(data).digest('hex');
const upstream = `https://raw.githubusercontent.com/videowhisper/videowhisper-webrtc/${pin.commit}/`;
const output = resolve(process.argv[2] || '.deploy/signaling');

async function fetchFile(name) {
  const response = await fetch(upstream + name, { redirect: 'error', signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`Core source unavailable: ${name}`);
  return Buffer.from(await response.arrayBuffer());
}

await mkdir(output, { recursive: true, mode: 0o700 });
if ((await readdir(output)).length) throw new Error('Use a new or empty signaling output directory');

const manifestBytes = await fetchFile('free-source-manifest.json');
if (digest(manifestBytes) !== pin.manifestSha256) throw new Error('Core manifest digest mismatch');
const manifest = JSON.parse(manifestBytes);
if (manifest.edition !== 'free' || `v${manifest.version}` !== pin.tag) throw new Error('Invalid core manifest');
const entries = Object.entries(manifest.files);

for (let index = 0; index < entries.length; index += 6) {
  await Promise.all(entries.slice(index, index + 6).map(async ([name, expected]) => {
    if (!/^(?:\.env\.example|\.gitignore|[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9]+)*(?:\/[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9]+)*)*)$/.test(name) ||
        !/^[a-f0-9]{64}$/.test(expected)) throw new Error('Unsafe core manifest entry');
    const target = resolve(output, name);
    const bytes = await fetchFile(name);
    if (digest(bytes) !== expected) throw new Error(`Core digest mismatch: ${name}`);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: 'wx' });
  }));
}
await writeFile(resolve(output, 'free-source-manifest.json'), manifestBytes, { flag: 'wx' });
console.log(`Prepared ${entries.length} verified files from ${pin.tag}.`);
