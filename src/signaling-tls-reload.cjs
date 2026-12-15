'use strict';

const fs = require('node:fs');
const tls = require('node:tls');
const { X509Certificate, createPrivateKey } = require('node:crypto');

const MAX_FILE = 128 * 1024;

function readBounded(name) {
  const fd = fs.openSync(name, 'r');
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.size < 1 || before.size > MAX_FILE) throw Error('TLS file size/type');
    const buffer = Buffer.alloc(MAX_FILE + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    const data = buffer.subarray(0, length);
    const after = fs.fstatSync(fd);
    if (data.length !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw Error('TLS file changed during read');
    return data;
  } finally { fs.closeSync(fd); }
}

function loadOptions(prefix) {
  if (typeof prefix !== 'string' || !prefix) throw Error('TLS prefix required');
  return { key: readBounded(prefix + '.key'), cert: readBounded(prefix + '.crt'), ca: readBounded(prefix + '.pem') };
}

function describe(options) {
  const leaf = new X509Certificate(options.cert);
  const key = createPrivateKey(options.key);
  if (!leaf.checkPrivateKey(key)) throw Error('TLS certificate/key mismatch');
  const from = Date.parse(leaf.validFrom), until = Date.parse(leaf.validTo);
  if (!Number.isFinite(from) || !Number.isFinite(until) || until <= from) throw Error('Invalid TLS certificate validity');
  return { from, until, subject: leaf.subject, fingerprintSha256: leaf.fingerprint256.replace(/:/g, '').toLowerCase() };
}

/** Local OS-signal only. No HTTP endpoint and no new network access. */
function attachTLSReload(server, prefix, initialOptions, logger = console) {
  let active = describe(initialOptions);
  let attempts = 0, successes = 0, lastResult = 'startup', lastAt = null;
  function reload() {
    attempts += 1;
    lastAt = new Date().toISOString();
    try {
      const options = loadOptions(prefix);
      const next = describe(options);
      const now = Date.now();
      if (next.from > now || next.until <= now) throw Error('TLS certificate not currently valid');
      // Fully construct a candidate context first. Invalid or partially
      // replaced files never replace the active TLS context. The caller
      // stages all files and verifies hostname, chain and trust independently.
      tls.createSecureContext(options);
      server.setSecureContext(options);
      active = next;
      successes += 1;
      lastResult = 'success';
      logger.log('VW_TLS_RELOAD ' + JSON.stringify({ result: 'success', fingerprintSha256: next.fingerprintSha256, at: lastAt }));
      return true;
    } catch (_) {
      // Do not log paths, PEM, OpenSSL stack or other private data.
      lastResult = 'rejected';
      logger.warn('VW_TLS_RELOAD ' + JSON.stringify({ result: 'rejected', at: lastAt }));
      return false;
    }
  }
  function getCertificateInfo() {
    const now = Date.now();
    return { valid: active.from <= now && active.until > now, expirationDate: new Date(active.until).toISOString(),
      daysUntilExpiry: Math.floor((active.until - now) / 86400000), subject: active.subject,
      fingerprintSha256: active.fingerprintSha256, reloadSupport: 'sighup-v1',
      reload: { attempts, successes, lastResult, lastAt } };
  }
  process.on('SIGHUP', reload);
  return { reload, getCertificateInfo, close: () => process.removeListener('SIGHUP', reload) };
}

module.exports = { loadOptions, attachTLSReload };
