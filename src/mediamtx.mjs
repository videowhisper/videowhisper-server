import { createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { boundedText } from './accounts.mjs';

const MAX_STATUS_BYTES = 64 * 1024;

export function mediaMTXStatus(value, signingKey) {
  if (!value) return null;
  const endpoint = new URL(value);
  const privateHTTP = endpoint.protocol === 'http:' && ['127.0.0.1', '[::1]', 'mediamtx'].includes(endpoint.hostname);
  if ((!privateHTTP && endpoint.protocol !== 'https:') || endpoint.username || endpoint.password ||
      endpoint.pathname !== '/' || endpoint.search || endpoint.hash) {
    throw new Error('Configure a fixed private MediaMTX API origin');
  }
  const token = createHmac('sha256', signingKey).update('videowhisper-mediamtx-control-v1').digest('base64url');

  async function sample(url) {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(1500),
    });
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('MediaMTX status unavailable');
    }
    return JSON.parse(await boundedText(response.body, MAX_STATUS_BYTES));
  }

  return {
    token,
    async receiving(path) {
      const url = new URL(`/v3/paths/get/${encodeURIComponent(path)}`, endpoint);
      const first = await sample(url);
      if (first?.name !== path || first.online !== true || first.source?.type !== 'webRTCSession' ||
          !first.source.id || !Number.isSafeInteger(first.inboundBytes)) return false;
      await delay(350);
      const second = await sample(url);
      return second?.name === path && second.online === true && second.source?.type === 'webRTCSession' &&
        second.source.id === first.source.id && Number.isSafeInteger(second.inboundBytes) && second.inboundBytes > first.inboundBytes;
    },
  };
}
