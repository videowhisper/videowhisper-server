import { createHash } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serverBranding } from './server-branding.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');
const moduleSource = await readFile(new URL('../src/signaling-tls-reload.cjs', import.meta.url));
function once(text, before, after) {
  const i = text.indexOf(before);
  if (i < 0 || text.indexOf(before, i + before.length) !== -1) throw Error('TLS overlay context changed; review pinned core');
  return text.slice(0, i) + after + text.slice(i + before.length);
}

/** Apply only after the immutable public core hash has been validated. */
export function serverTLSReload(manifestBytes, source) {
  const files = serverBranding(manifestBytes, source);
  const branded = files.get('server.js');
  let text = branded.toString('utf8');
  const start = "const options = {\n  key: fs.readFileSync(process.env.CERTIFICATE  + '.key'),";
  const i = text.indexOf(start), endMarker = 'const server = https.createServer(options, app);';
  const end = text.indexOf(endMarker, i);
  if (i < 0 || end < i || text.indexOf(start, i + 1) !== -1 || text.indexOf(endMarker, end + 1) !== -1) throw Error('TLS startup context changed');
  text = text.slice(0, i) + "const { loadOptions, attachTLSReload } = require('./modules/tls-reload.cjs');\nconst options = loadOptions(process.env.CERTIFICATE);\nconst server = https.createServer(options, app);\nconst tlsReloader = attachTLSReload(server, process.env.CERTIFICATE, options);" + text.slice(end + endMarker.length);
  const fn = 'function getCertificateInfo() {';
  const s = text.indexOf(fn), marker = '// Suppress deprecation warnings in production';
  const e = text.indexOf(marker, s);
  if (s < 0 || e < s || text.indexOf(fn, s + 1) !== -1 || text.indexOf(marker, e + 1) !== -1) throw Error('TLS status context changed');
  text = text.slice(0, s) + 'function getCertificateInfo() { return tlsReloader.getCertificateInfo(); }\n\n' + text.slice(e);
  text = once(text, '      subject: certInfo.subject\n', '      subject: certInfo.subject,\n      fingerprintSha256: certInfo.fingerprintSha256,\n      reloadSupport: certInfo.reloadSupport,\n      reload: certInfo.reload\n');
  const modified = Buffer.from(text);
  files.set('server.js', modified);
  files.set('modules/tls-reload.cjs', moduleSource);
  files.set('tls-runtime-manifest.json', Buffer.from(JSON.stringify({ integration: 'signaling-tls-sighup-v1', brandedServerSha256: sha(branded), files: {'server.js':sha(modified),'modules/tls-reload.cjs':sha(moduleSource)} }, null, 2) + '\n'));
  return files;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw Error('Usage: node server-tls-reload.mjs /verified-core');
  const core = resolve(process.argv[2]);
  for (const name of ['free-source-manifest.json', 'server.js']) if (!(await lstat(resolve(core, name))).isFile()) throw Error('Expected regular verified core');
  const files = serverTLSReload(await readFile(resolve(core, 'free-source-manifest.json')), await readFile(resolve(core, 'server.js')));
  for (const [name, bytes] of files) await writeFile(resolve(core, name), bytes, { flag: name === 'server.js' ? 'w' : 'wx' });
  console.log('Integrated verified public TLS reload overlay. No publication or deployment.');
}
