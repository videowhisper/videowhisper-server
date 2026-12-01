import { createHash, randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

if (!process.argv[2]) throw new Error('Choose a private local fixture directory');
const destination = resolve(process.argv[2]);
await mkdir(destination, { recursive: true, mode: 0o700 });
const key = randomBytes(32).toString('hex');
const token = randomBytes(24).toString('hex');
const contents = {
  'demo.example': {
    tokenSha256: createHash('sha256').update(token).digest('hex'),
    streamingMedia: {
      enabled: true, engines: ['mediamtx', 'nginx'], maxStreams: 2, publicPlayback: true, leaseSeconds: 900,
    },
  },
};
const config = [
  `VWS_STREAMING_SIGNING_KEY=${key}`,
  'VWS_ALLOW_INSECURE_LOOPBACK=1',
  'VWS_WEBRTC_URL=http://127.0.0.1:9489',
  'VWS_RTMP_URL=rtmp://127.0.0.1:9435',
  'VWS_SEGMENT_URL=http://127.0.0.1:9480',
  'VWS_WEBRTC_ORIGIN=http://127.0.0.1:9488',
  'VWS_WEBRTC_HOST=127.0.0.1',
  'VWS_LOCAL_ACCOUNTS_FILE=/run/vws/accounts.json',
  `VWS_ACCOUNTS_HOST_FILE=${destination}/accounts.json`,
  `VWS_SIGNALING_ENV=${destination}/signaling.env`,
  `VWS_SIGNALING_CERTS=${destination}/certs`,
  '',
].join('\n');
await writeFile(resolve(destination, 'lab.env'), config, { flag: 'wx', mode: 0o600 });
await writeFile(resolve(destination, 'accounts.json'), JSON.stringify(contents, null, 2) + '\n', { flag: 'wx', mode: 0o644 });
await writeFile(resolve(destination, 'demo-token'), token + '\n', { flag: 'wx', mode: 0o600 });
// Reuse the same named disposable account for the optional signaling profile.
// Static accounts need neither CRM nor a database. The site callback, when
// configured, remains responsible for user/PIN authorization.
const signaling = [
  'NODE_ENV=production', 'STATIC_ACCOUNT=demo.example', `STATIC_TOKEN=${token}`,
  'STATIC_LOGIN=', `API_KEY=${randomBytes(32).toString('hex')}`,
  'CONFERENCE_ENABLED=1', 'WEBRTC_PROBE_DISABLED=1', 'DB_HOST=', '',
].join('\n');
await writeFile(resolve(destination, 'signaling.env'), signaling, { flag: 'wx', mode: 0o600 });
await mkdir(resolve(destination, 'certs'), { mode: 0o700 });
console.log('Generated a loopback fixture account for media and optional signaling. The demo credential is in demo-token; configure a trusted TLS certificate and site login callback before starting signaling.');
