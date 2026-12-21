import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ACCOUNT, accountReader, boundedText } from './accounts.mjs';
import { MEDIA_PATH, mediaPath, openGrants, safeEqual, STREAM } from './grants.mjs';
import { mediaMTXStatus } from './mediamtx.mjs';
import { mediaCapacityObserver } from './capacity.mjs';
import { WEBINAR_PATH, webinarAuthorizer, webinarJournal } from './webinars.mjs';

const MAX_REQUEST = 4096;
const BEARER = /^Bearer ([a-zA-Z0-9._~-]{16,512})$/i;
const SEGMENT = /^\/(hls|dash)\/([a-z0-9-]+)\/[a-zA-Z0-9_.-]+$/;

function bearer(request) {
  return BEARER.exec(request.headers.authorization ?? '')?.[1] ?? '';
}

function reply(response, status, body) {
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

function handle(handler) {
  return async (request, response) => {
    try {
      await handler(request, response);
    } catch (error) {
      const status = error instanceof SyntaxError ? 400 : error instanceof RangeError ? 413 : 503;
      if (!response.headersSent && !response.destroyed) reply(response, status, { error: 'Request could not be completed' });
    }
  };
}

function http(handler) {
  return createServer({ headersTimeout: 5000, requestTimeout: 8000, maxHeaderSize: 8192 }, handle(handler));
}

export function streamingServers({ grants, readAccount, endpoints, mediaStatus = null, authorizeWebinar = null }) {
  const stopping = new Map();
  function finishStop(item) {
    if (stopping.has(item.path)) return stopping.get(item.path);
    const work = (async () => {
      await mediaStatus.closeWebRTC(item.path);
      if (!grants.finishHardStop(item.path, item.generation)) throw Error('Media stop state changed');
    })();
    stopping.set(item.path, work);
    work.finally(() => { if (stopping.get(item.path) === work) stopping.delete(item.path); }).catch(() => {});
    return work;
  }
  let recovering = false, recoveryOffset = 0;
  async function recoverHardStops() {
    if (recovering || !mediaStatus?.closeWebRTC) return;
    recovering = true;
    try {
      const pending = grants.pendingHardStops();
      if (!pending.length) { recoveryOffset = 0; return; }
      const selected = Math.min(4, pending.length);
      const start = recoveryOffset % pending.length;
      recoveryOffset = (start + selected) % pending.length;
      for (const item of Array.from({length: selected}, (_, index) => pending[(start + index) % pending.length])) {
        try { await finishStop(item); } catch { /* Persist for the next bounded retry. */ }
      }
    } finally { recovering = false; }
  }
  const control = http(async (request, response) => {
    if (request.method === 'GET' && request.url === '/health') return reply(response, 200, { status: 'ok' });
    const checking = request.method === 'POST' && request.url === '/v1/streams/status';
    if (!checking && (request.url !== '/v1/streams' || !['POST', 'DELETE'].includes(request.method))) return reply(response, 404);
    const credential = bearer(request);
    if (!credential) return reply(response, 401);
    const input = JSON.parse(await boundedText(request, MAX_REQUEST));
    if (!input || typeof input.account !== 'string' || typeof input.stream !== 'string' ||
        !ACCOUNT.test(input.account) || !STREAM.test(input.stream) ||
        typeof input.engine !== 'string' || !Object.hasOwn(endpoints, input.engine)) return reply(response, 400);
    const { account, stream, engine } = input;
    const deadline = input.leaseEndsAt;
    if (deadline !== undefined && (!Number.isSafeInteger(deadline) || deadline <= Date.now() ||
        deadline > Date.now() + 3600000 || request.method !== 'POST' || checking)) return reply(response, 400);
    if (checking) {
      if (engine !== 'mediamtx' || !mediaStatus) return reply(response, 404);
      const path = mediaPath(account, stream, engine);
      if (!grants.authorize(engine, 'publish', path, credential)) return reply(response, 403);
      const receiving = await mediaStatus.receiving(path);
      if (!grants.authorize(engine, 'publish', path, credential)) return reply(response, 403);
      return reply(response, 200, { receiving, ...endpoints[engine](path) });
    }
    const policy = await readAccount(account, credential);
    if (!policy?.engines.has(engine)) return reply(response, 403);
    if (request.method === 'DELETE') {
      if (input.hardStop === true && engine === 'mediamtx') {
        if (!mediaStatus?.closeWebRTC) return reply(response, 503);
        const item = grants.beginHardStop(account, stream);
        if (item) await finishStop(item);
      } else grants.revoke(account, engine, stream);
      return reply(response, 204);
    }
    if (deadline !== undefined && (policy.publicPlayback || (engine === 'mediamtx' && !mediaStatus?.closeWebRTC))) return reply(response, 403);
    if (policy.maxReaders !== undefined && (engine !== 'mediamtx' || !mediaStatus?.ensureReaders)) return reply(response, 503);
    const grant = grants.issue(account, engine, stream, policy, deadline);
    if (!grant) return reply(response, 409, { error: 'Stream limit reached' });
    if (grant.maxReaders !== undefined) await mediaStatus.ensureReaders(grant.path, grant.maxReaders);
    return reply(response, 200, { ...grant, ...endpoints[engine](grant.path),
      ...(deadline === undefined ? {} : { conferenceLease: 1 }),
      ...(engine === 'mediamtx' && mediaStatus ? { encoderStatus: true } : {}) });
  });

  const callbacks = http(async (request, response) => {
    if (request.method === 'POST' && request.url === '/internal/mediamtx/auth') {
      const data = JSON.parse(await boundedText(request, MAX_REQUEST));
      if (data?.action === 'api') {
        return reply(response, mediaStatus && safeEqual(data.token || data.password, mediaStatus.token) ? 204 : 401);
      }
      if (typeof data?.path === 'string' && WEBINAR_PATH.test(data.path)) {
        const webinar = await authorizeWebinar?.(data);
        return webinar ? reply(response, 200, webinar) : reply(response, 401);
      }
      if (data?.protocol !== 'webrtc' || !['publish', 'read'].includes(data.action) ||
          typeof data.path !== 'string' || !MEDIA_PATH.test(data.path)) return reply(response, 401);
      const grant = grants.authorize('mediamtx', data.action, data.path, data.token || data.password);
      if (grant?.maxReaders !== undefined) {
        if (!mediaStatus?.ensureReaders) return reply(response, 401);
        await mediaStatus.ensureReaders(data.path, grant.maxReaders);
        // The asynchronous API check must not allow a revoked credential.
        if (!grants.authorize('mediamtx', data.action, data.path, data.token || data.password)) return reply(response, 401);
      }
      return grant ? reply(response, 200, { expireAt: new Date(grant.expires).toISOString() }) : reply(response, 401);
    }
    if (request.method === 'POST' && request.url === '/internal/nginx/publish') {
      const data = new URLSearchParams(await boundedText(request, MAX_REQUEST));
      const path = data.get('name') ?? '';
      const grant = data.get('app') === 'ingest' && MEDIA_PATH.test(path) &&
        grants.authorize('nginx', 'publish', path, data.get('mediaToken'));
      return reply(response, grant ? 200 : 401);
    }
    if (request.method === 'GET' && request.url === '/internal/nginx/read') {
      const original = request.headers['x-original-uri'];
      const path = typeof original === 'string' && SEGMENT.exec(original)?.[2];
      const grant = path && MEDIA_PATH.test(path) && grants.authorize('nginx', 'read', path, bearer(request));
      return reply(response, grant ? 200 : 401);
    }
    return reply(response, 404);
  });
  const stopMonitor = authorizeWebinar?.start?.();
  if (stopMonitor) callbacks.once('close', stopMonitor);
  return { control, callbacks, recoverHardStops };
}

function base(value, transport, loopback) {
  const url = new URL(value);
  const local = loopback && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== `${transport}s:` && !(local && url.protocol === `${transport}:`))) {
    throw new Error('Invalid media base URL');
  }
  return url.href.replace(/\/$/, '');
}

export function start(env, {createWebinarAuthorizer, onCapacity} = {}) {
  const signingKey = env.VWS_STREAMING_SIGNING_KEY;
  if (!/^[a-f0-9]{64}$/i.test(signingKey ?? '')) throw new Error('Set a private 32-byte hex VWS_STREAMING_SIGNING_KEY');
  const allowInsecureLoopback = env.VWS_ALLOW_INSECURE_LOOPBACK === '1';
  const endpoints = {};
  if (env.VWS_WEBRTC_URL) {
    const webrtc = base(env.VWS_WEBRTC_URL, 'http', allowInsecureLoopback);
    endpoints.mediamtx = path => ({ whipURL: `${webrtc}/${path}/whip`, whepURL: `${webrtc}/${path}/whep` });
  }
  if (env.VWS_RTMP_URL || env.VWS_SEGMENT_URL) {
    const rtmp = base(env.VWS_RTMP_URL, 'rtmp', allowInsecureLoopback);
    const http = base(env.VWS_SEGMENT_URL, 'http', allowInsecureLoopback);
    endpoints.nginx = path => ({
      rtmpServer: `${rtmp}/ingest`, streamKey: path,
      hlsURL: `${http}/hls/${path}/index.m3u8`, dashURL: `${http}/dash/${path}/index.mpd`,
    });
  }
  if (!Object.keys(endpoints).length) throw new Error('Enable at least one streaming engine');
  const readAccount = accountReader({
    crmURL: env.VWS_CRM_SETTINGS_URL, localFile: env.VWS_LOCAL_ACCOUNTS_FILE,
    crmAccount: env.VWS_CRM_ACCOUNT, crmPolicyField: env.VWS_CRM_POLICY_FIELD || undefined, allowInsecureLoopback,
  });
  const key = Buffer.from(signingKey, 'hex');
  const maxActive = env.VWS_MAX_ACTIVE_GRANTS === undefined ? 1000 : Number(env.VWS_MAX_ACTIVE_GRANTS);
  const reserveBudget = Boolean(env.VWS_MAX_READER_SLOTS || env.VWS_MAX_RESERVED_KBPS);
  const grants = openGrants(resolve(env.VWS_GRANTS_FILE || '.runtime/grants.json'), key, Date.now, maxActive,
    reserveBudget ? {maxReaderSlots:Number(env.VWS_MAX_READER_SLOTS),maxReservedKbps:Number(env.VWS_MAX_RESERVED_KBPS)} : null);
  const mediaStatus = endpoints.mediamtx ? mediaMTXStatus(env.VWS_MEDIAMTX_API_URL, key) : null;
  if ((reserveBudget || env.VWS_MEDIA_IDLE_CLEANUP === '1') && !mediaStatus) throw new Error('Managed media limits require the private control API');
  if (createWebinarAuthorizer && (!mediaStatus || env.VWS_WEBINAR_CALLBACK_URL)) throw Error('Configure one webinar adapter');
  const authorizeWebinar = createWebinarAuthorizer ?
    createWebinarAuthorizer({mediaStatus, grants, key, allowInsecureLoopback}) : endpoints.mediamtx ?
    webinarAuthorizer(env.VWS_WEBINAR_CALLBACK_URL, {
      maxWindowSeconds: env.VWS_WEBINAR_MAX_WINDOW_SECONDS,
      allowInsecureLoopback, mediaStatus,
      journal: webinarJournal(resolve(env.VWS_GRANTS_FILE || '.runtime/grants.json') + '.webinar', key),
    }) : null;
  const { control, callbacks, recoverHardStops } = streamingServers({ grants, readAccount, endpoints, mediaStatus, authorizeWebinar });
  const port = (value, fallback) => {
    const number = value === undefined ? fallback : Number(value);
    if (!Number.isInteger(number) || number < 1024 || number > 65535) throw new Error('Invalid service port');
    return number;
  };
  const controlPort = port(env.VWS_CONTROL_PORT, 9490), callbackPort = port(env.VWS_CALLBACK_PORT, 9491);
  if (controlPort === callbackPort) throw new Error('Control and callback ports must differ');
  control.listen(controlPort, env.VWS_CONTROL_HOST || '127.0.0.1');
  callbacks.listen(callbackPort, env.VWS_CALLBACK_HOST || '127.0.0.1');
  if (mediaStatus) {
    // Independent of the optional capacity observer; a pending stop must
    // survive controller restarts and transient private API failure.
    setInterval(() => { if (grants.pendingHardStops().length) void recoverHardStops().catch(() => console.warn('Managed media stop recovery unavailable')); }, 10000).unref();
    const review = mediaCapacityObserver({grants,mediaStatus,cleanup:env.VWS_MEDIA_IDLE_CLEANUP === '1',
      report: result => { if(result.sustainedOvershoots || result.expiredOnline || result.idleRevoked || result.configCleanupPending || result.hardStopPending) console.log(JSON.stringify({mediaCapacity:result})); }});
    const observe = async () => {
      if (!(onCapacity || reserveBudget || env.VWS_MEDIA_IDLE_CLEANUP === '1' || grants.retiredConfigs().length || grants.pendingHardStops().length || grants.snapshot().some(g=>g.maxReaders!==undefined))) return;
      try {
        const result = await review();
        if (result) await onCapacity?.(result);
      } catch {
        console.warn('Managed media capacity observation unavailable');
        try { await onCapacity?.(null); } catch { /* Missing updates become stale. */ }
      }
    };
    if (onCapacity) void observe();
    setInterval(observe,10000).unref();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) start(process.env);
