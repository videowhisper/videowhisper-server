import { boundedText } from './accounts.mjs';

export const WEBINAR_PATH = /^vww-[a-f0-9]{64}$/;
const GRANT = /^[1-9][0-9]{0,17}\.[1-9][0-9]{0,17}\.(publish|read)\.([1-9][0-9]{9})\.[a-f0-9-]{36}\.[a-f0-9]{64}$/;
const MEDIA_AUTH = '/videowhisper-webinars/v1/media-auth';
const MAX_EVENT_MS = 3 * 60 * 60 * 1000;

export function webinarAuthorizer(value, { allowInsecureLoopback = false, lookup = fetch, now = Date.now } = {}) {
  if (!value) return null;
  const url = new URL(value);
  const local = allowInsecureLoopback && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  const route = url.pathname.endsWith('/wp-json' + MEDIA_AUTH) && !url.search;
  const plainRoute = url.searchParams.get('rest_route') === MEDIA_AUTH && [...url.searchParams].length === 1;
  if ((!route && !plainRoute) || url.username || url.password || url.hash ||
      (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) {
    throw new Error('Configure one fixed HTTPS WordPress webinar authorization URL');
  }
  let pending = 0;
  let room;
  const roomAvailable = (path, time) => !room || room.expires <= time || room.path === path;
  return async data => {
    const { action, path, protocol, token } = data;
    const grant = typeof token === 'string' && token.length <= 180 && GRANT.exec(token);
    const requestedAt = now();
    if (pending >= 12 || protocol !== 'webrtc' || typeof path !== 'string' || !WEBINAR_PATH.test(path) ||
        !roomAvailable(path, requestedAt) || !grant || grant[1] !== action || Number(grant[2]) * 1000 <= requestedAt ||
        Number(grant[2]) * 1000 > requestedAt + 35_000) return null;
    ++pending;
    try {
      const response = await lookup(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ action, path, protocol, token }),
        redirect: 'error',
        signal: AbortSignal.timeout(1500),
      });
      if (response.status !== 200 || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel();
        return null;
      }
      const result = JSON.parse(await boundedText(response.body, 1024));
      const expires = typeof result?.expireAt === 'string' && Date.parse(result.expireAt);
      const current = now();
      if (!Number.isFinite(expires) || expires <= current || expires > current + MAX_EVENT_MS ||
          !roomAvailable(path, current)) return null;
      room = { path, expires };
      return { expireAt: new Date(expires).toISOString() };
    } catch {
      return null;
    } finally {
      --pending;
    }
  };
}
