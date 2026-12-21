import { createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { boundedText } from './accounts.mjs';
import { MEDIA_PATH } from './grants.mjs';
import { WEBINAR_PATH } from './webinars.mjs';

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

  async function call(url, method = 'GET', body) {
    const response = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? {'Content-Type':'application/json'} : {}) },
      ...(body ? {body:JSON.stringify(body)} : {}),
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
    const text = await boundedText(response.body, MAX_STATUS_BYTES);
    return text ? JSON.parse(text) : true;
  }
  const sample = url => call(url);
  function pathName(path) {
    if (!MEDIA_PATH.test(path) || !path.startsWith('m-')) throw new Error('Invalid managed media path');
    return encodeURIComponent(path);
  }
  const pathURL = path => new URL(`/v3/paths/get/${pathName(path)}`, endpoint);
  const configURL = (path, action) => new URL(`/v3/config/paths/${action}/${pathName(path)}`, endpoint);
  const idle = state => !state || (!state.online && Array.isArray(state.readers) && state.readers.length === 0 && !state.source);
  const locks = new Map();
  async function locked(path, action) {
    const previous = locks.get(path) || Promise.resolve();
    const work = previous.catch(()=>{}).then(action);
    locks.set(path, work);
    try { return await work; } finally { if (locks.get(path) === work) locks.delete(path); }
  }

  async function closeExact(path) {
    return locked(path, async () => {
      const subjects = async () => {
        // Session inventory includes peers while negotiating, not only
        // the established source/readers on the path. Do not interpret
        // a partial/paginated inventory as proof of a completed stop.
        const current = await sample(new URL('/v3/webrtc/sessions/list?itemsPerPage=100',endpoint));
        if (!current || !Array.isArray(current.items) || current.itemCount !== current.items.length || current.items.length > 100) throw Error('Incomplete media session snapshot');
        return current.items.filter(peer => peer.path === path);
      };
      for (let attempt = 0; attempt < 2; ++attempt) {
        const peers = await subjects();
        if (peers.some(peer => !/^[a-f0-9-]{36}$/.test(peer.id ?? '')) || peers.length > 17) throw new Error('Invalid or excessive media session scope');
        // Only the exact already revoked path. Sample twice even if the
        // first list is empty, allowing a bounded negotiation grace.
        if (peers.length) await Promise.all(peers.map(({id}) => call(new URL('/v3/webrtc/sessions/kick/' + id, endpoint), 'POST')));
        await delay(350);
      }
      if ((await subjects()).length) throw new Error('Media path still has connected peers');
    });
  }

  return {
    token,
    async ensureReaders(path, readers) {
      if (!Number.isInteger(readers) || readers < 1 || readers > 16) throw new Error('Invalid viewer cap');
      return locked(path, async () => {
        const get = () => sample(configURL(path,'get'));
        const config = await get();
        if (config?.name === path && config.maxReaders === readers) return true;
        if (config && config.name !== path) throw new Error('Unexpected media path configuration');
        if (config && !idle(await sample(pathURL(path)))) throw new Error('Active path cannot be reconfigured');
        if (!config) await call(configURL(path,'add'),'POST',{maxReaders:readers,overridePublisher:false,record:false});
        else await call(configURL(path,'patch'),'PATCH',{maxReaders:readers});
        const verified = await get();
        if (verified?.name !== path || verified.maxReaders !== readers) throw new Error('Viewer cap not installed');
        return true;
      });
    },
    async paths() {
      const state = await sample(new URL('/v3/paths/list',endpoint));
      if (!state || !Array.isArray(state.items) || state.itemCount !== state.items.length || state.items.length > 100) throw new Error('Incomplete media path sample');
      return state.items;
    },
    async path(path) { return sample(pathURL(path)); },
    async closeWebRTC(path) {
      pathName(path);
      return closeExact(path);
    },
    async webinarPath(path) {
      if (typeof path !== 'string' || !WEBINAR_PATH.test(path)) throw Error('Invalid webinar path');
      return sample(new URL('/v3/paths/get/' + path,endpoint));
    },
    // Read only. Never change engine configuration from an authorization callback.
    async readerLimits() {
      const current = await sample(new URL('/v3/config/paths/list?itemsPerPage=100',endpoint));
      if (!current || !Array.isArray(current.items) || current.itemCount !== current.items.length ||
          current.items.length > 100) throw Error('Incomplete reader configuration');
      return current.items.map(({name,maxReaders,overridePublisher,record}) =>
        ({name,maxReaders,overridePublisher,record}));
    },
    async closeWebinar(path) {
      if (typeof path !== 'string' || !WEBINAR_PATH.test(path)) throw Error('Invalid webinar path');
      return closeExact(path);
    },
    async dropIdleConfig(path, readers, stillInactive) {
      return locked(path, async () => {
        if (!stillInactive() || !idle(await sample(pathURL(path)))) return false;
        const config = await sample(configURL(path,'get'));
        if (!config) return true;
        if (config.name !== path || config.maxReaders !== readers || !stillInactive()) return false;
        await call(configURL(path,'delete'),'DELETE');
        return true;
      });
    },
    async receiving(path) {
      const url = pathURL(path);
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
