import { createHmac } from 'node:crypto';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { boundedText } from './accounts.mjs';
import { safeEqual } from './grants.mjs';

export const WEBINAR_PATH = /^vww-[a-f0-9]{64}$/;
const GRANT = /^([1-9][0-9]{0,17})\.[1-9][0-9]{0,17}\.(publish|read)\.([1-9][0-9]{9})\.[a-f0-9-]{36}\.[a-f0-9]{64}$/;
const MEDIA_AUTH = '/videowhisper-webinars/v1/media-auth';
const DEFAULT_WINDOW_SECONDS = 3 * 60 * 60;

// One writer per adapter. Persist only the exact opaque path and its MAC.
// After a restart, close that path before admitting another presenter.
export function webinarJournal(file, key) {
  function mac(path) {
    return createHmac('sha256', key).update('webinar/1/' + path).digest('hex');
  }
  return {
    load() {
      if (!existsSync(file)) return null;
      const {path, signature} = JSON.parse(readFileSync(file, 'utf8'));
      if (typeof path !== 'string' || !WEBINAR_PATH.test(path) || !safeEqual(signature, mac(path))) {
        throw Error('Invalid webinar journal');
      }
      return path;
    },
    save(path) {
      if (typeof path !== 'string' || !WEBINAR_PATH.test(path)) throw Error('Invalid webinar path');
      writeFileSync(file + '.tmp', JSON.stringify({path, signature:mac(path)}), {mode:0o600, flush:true});
      renameSync(file + '.tmp', file);
    },
    clear() {
      if (existsSync(file)) unlinkSync(file);
    },
  };
}

export function webinarAuthorizer(value, {
  allowInsecureLoopback = false, lookup = fetch, now = Date.now, mediaStatus, journal,
  maxWindowSeconds = DEFAULT_WINDOW_SECONDS,
} = {}) {
  if (!value) return null;
  // A managed controller applies each plan's own running deadline after the
  // signed calendar check. A zero window never bypasses the calendar itself.
  if (!/^(0|[1-9][0-9]{0,9})$/.test(String(maxWindowSeconds)) ||
      !['number','string'].includes(typeof maxWindowSeconds)) throw Error('Invalid webinar window');
  const windowMs = Number(maxWindowSeconds) * 1000;
  const url = new URL(value);
  const local = allowInsecureLoopback && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  const route = url.pathname.endsWith('/wp-json' + MEDIA_AUTH) && !url.search;
  const plainRoute = url.searchParams.get('rest_route') === MEDIA_AUTH && [...url.searchParams].length === 1;
  if ((!route && !plainRoute) || url.username || url.password || url.hash ||
      (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) {
    throw new Error('Configure one fixed HTTPS WordPress webinar authorization URL');
  }
  if (typeof mediaStatus?.closeWebinar !== 'function') throw Error('Webinars require the private MediaMTX API');

  async function callback(body) {
    const response = await lookup(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(1500),
    });
    if (response.status !== 200 || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel();
      if ([401,403,404,410].includes(response.status)) return {active:false};
      throw Error('Webinar authorization unavailable');
    }
    return JSON.parse(await boundedText(response.body, 1024));
  }

  let pending = 0, generation = 0, work;
  const previous = journal?.load();
  let room = previous ? {path:previous, closing:true} : null;
  function available(path, time) {
    return !room || (!room.closing && room.expires > time && room.path === path);
  }

  // One check per live event, independent of viewer count and client polling.
  // Never unlock on a failed or partial inventory. Retry on the next tick.
  async function review() {
    const active = room;
    if (!active) return;
    if (!active.closing && active.expires > now()) {
      try {
        const status = await callback({action:'status', protocol:'webrtc', path:active.path, monitor:active.monitor});
        if (typeof status?.active !== 'boolean') throw Error('Invalid webinar status');
        if (status.active && active.expires > now()) {
          active.missed = 0;
          return;
        }
      } catch {
        if (++active.missed < 2 && active.expires > now()) return;
      }
    }
    if (!active.closing) {
      active.closing = true;
      ++generation;
    }
    await mediaStatus.closeWebinar(active.path);
    journal?.clear();
    room = null;
  }
  function check() {
    if (!work) work = review().finally(() => { work = null; });
    return work;
  }

  async function authorize(data) {
    const { action, path, protocol, token } = data;
    const grant = typeof token === 'string' && token.length <= 180 && GRANT.exec(token);
    const requestedAt = now(), epoch = generation;
    if (pending >= 12 || protocol !== 'webrtc' || typeof path !== 'string' || !WEBINAR_PATH.test(path) ||
        !available(path, requestedAt) || !grant || grant[2] !== action || Number(grant[3]) * 1000 <= requestedAt ||
        Number(grant[3]) * 1000 > requestedAt + 35_000) return null;
    ++pending;
    try {
      const result = await callback({ action, path, protocol, token, track:'v1' });
      const expires = typeof result?.expireAt === 'string' && Date.parse(result.expireAt);
      const current = now();
      const monitor = result?.monitor;
      if (!Number.isFinite(expires) || expires <= current || (windowMs > 0 && expires > current + windowMs) ||
          typeof monitor !== 'string' || !monitor.startsWith(grant[1] + '.' + expires / 1000 + '.') ||
          !/^[1-9][0-9]{0,17}\.[1-9][0-9]{9}\.[a-f0-9]{64}$/.test(monitor) ||
          epoch !== generation || !available(path, current) || Number(grant[3]) * 1000 <= current ||
          (room && room.monitor !== monitor)) return null;
      if (!room) {
        journal?.save(path);
        room = { path, expires, monitor, closing:false, missed:0 };
      }
      return { expireAt: new Date(expires).toISOString() };
    } catch {
      return null;
    } finally {
      --pending;
    }
  }

  authorize.check = check;
  authorize.start = () => {
    const tick = () => {
      if (room && !work) void check().catch(() => console.warn('Webinar stop pending, retrying'));
    };
    const timer = setInterval(tick, 2000);
    timer.unref();
    return () => clearInterval(timer);
  };
  return authorize;
}
