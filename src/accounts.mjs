import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { safeEqual } from './grants.mjs';

export const ACCOUNT = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const ENGINES = new Set(['mediamtx', 'nginx']);
const MAX_CRM_BYTES = 64 * 1024;

export function accountPolicy(value) {
  if (value?.enabled !== true || !Array.isArray(value.engines) || !value.engines.length ||
      value.engines.length > ENGINES.size || !value.engines.every(engine => ENGINES.has(engine)) ||
      !Number.isInteger(value.maxStreams) || value.maxStreams < 1 || value.maxStreams > 10 ||
      typeof value.publicPlayback !== 'boolean') return null;
  const leaseSeconds = value.leaseSeconds ?? 900;
  if (!Number.isInteger(leaseSeconds) || leaseSeconds < 30 || leaseSeconds > 3600) return null;
  const hasCapacity = Object.hasOwn(value, 'maxReaders') || Object.hasOwn(value, 'maxIngressKbps');
  if (hasCapacity && (!Number.isInteger(value.maxReaders) || value.maxReaders < 1 || value.maxReaders > 16 ||
      !Number.isInteger(value.maxIngressKbps) || value.maxIngressKbps < 128 || value.maxIngressKbps > 8000)) return null;
  return { engines: new Set(value.engines), maxStreams: value.maxStreams, publicPlayback: value.publicPlayback, leaseSeconds,
    ...(hasCapacity ? { maxReaders: value.maxReaders, maxIngressKbps: value.maxIngressKbps } : {}) };
}

export async function boundedText(stream, limit) {
  if (!stream) return '';
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > limit) throw new RangeError('Body is too large');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function accountReader({ crmURL, localFile, crmAccount, crmPolicyField = 'streamingMedia', allowInsecureLoopback = false, fetchResource = fetch }) {
  if (Boolean(crmURL) === Boolean(localFile)) throw new Error('Configure exactly one account source');
  if (localFile) {
    const accounts = JSON.parse(readFileSync(localFile, 'utf8'));
    return async (account, credential) => {
      const saved = Object.hasOwn(accounts, account) ? accounts[account] : null;
      const digest = createHash('sha256').update(credential).digest('hex');
      return safeEqual(saved?.tokenSha256, digest) ? accountPolicy(saved.streamingMedia) : null;
    };
  }
  if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(crmPolicyField) || (crmAccount && !ACCOUNT.test(crmAccount))) {
    throw new Error('Invalid CRM account or policy field');
  }
  const endpoint = new URL(crmURL);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      !(endpoint.protocol === 'https:' || (allowInsecureLoopback && loopback && endpoint.protocol === 'http:'))) {
    throw new Error('CRM settings require a fixed HTTPS URL');
  }
  return async (account, credential) => {
    if (crmAccount && crmAccount !== account) return null;
    try {
      const response = await fetchResource(endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000),
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ token: credential, client_plugin: 'videowhisper-server' }),
      });
      if (!response.ok) return null;
      const { settings } = JSON.parse(await boundedText(response.body, MAX_CRM_BYTES));
      if (settings?.lifecycle?.state && !['legacy', 'plan_changed', 'active', 'warning'].includes(settings.lifecycle.state)) return null;
      return settings?.vwsAccount?.toLowerCase() === account && Object.hasOwn(settings, crmPolicyField)
        ? accountPolicy(settings[crmPolicyField])
        : null;
    } catch {
      return null;
    }
  };
}
