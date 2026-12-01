import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { serverBranding } from '../scripts/server-branding.mjs';

if (!process.env.VWS_TEST_CORE) throw new Error('Set VWS_TEST_CORE to a freshly verified, unmodified public core directory');
const root = resolve(process.env.VWS_TEST_CORE);
const manifest = await readFile(resolve(root, 'free-source-manifest.json'));
const source = await readFile(resolve(root, 'server.js'));

test('brand the exact pinned source, preserving every other byte and recording provenance', () => {
  const files = serverBranding(manifest, source);
  const branded = files.get('server.js');
  assert.notDeepEqual(branded, source);
  assert.equal(branded.toString().replace('"server": "VideoWhisper Server",', '"server": "VideoWhisper WebRTC",'), source.toString());
  assert.equal(JSON.parse(files.get('branding-runtime-manifest.json')).files['server.js'], createHash('sha256').update(branded).digest('hex'));
  assert.throws(() => serverBranding(Buffer.concat([manifest, Buffer.from(' ')]), source), /manifest/);
  assert.throws(() => serverBranding(manifest, Buffer.concat([source, Buffer.from(' ')])), /server.js/);
  assert.throws(() => serverBranding(manifest, branded), /server.js/);
});
