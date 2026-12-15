/** Optional managed-media capacity observation and conservative idle cleanup. */
import { MEDIA_PATH } from './grants.mjs';

const isIdle = state => !state || (!state.online && !state.source && Array.isArray(state.readers) && !state.readers.length);

export function mediaCapacityObserver({ grants, mediaStatus, now = Date.now, cleanup = false,
  unusedMs = 300_000, stoppedMs = 60_000, report = () => {} }) {
  const history = new Map();
  let running = false;
  return async function review() {
    if (running) return null;
    running = true;
    try {
      const time = now();
      const rows = grants.snapshot().filter(g => g.engine === 'mediamtx');
      const paths = new Map((await mediaStatus.paths()).filter(p => MEDIA_PATH.test(p.name)).map(p=>[p.name,p]));
      const result = { activeGrants:0, readerSlots:0, reservedKbps:0, sustainedOvershoots:0, expiredOnline:0, idleRevoked:0, configCleanupPending:0 };
      const closing = grants.pendingHardStops();
      result.hardStopPending = closing.length;
      for (const stop of closing) { result.readerSlots += stop.readers; result.reservedKbps += stop.kbps; }
      for (const grant of rows) {
        const { path, generation, lastAuthorizedAt } = grant;
        const state = paths.get(path);
        const prior = history.get(path);
        const same = prior?.generation === generation;
        const active = !isIdle(state);
        const sample = { generation, at:time, wasActive:active || !!(same && prior.wasActive), idleSince:active ? null : same ? prior.idleSince ?? time : time,
          source:state?.source?.id ?? null, bytes:state?.inboundBytes, strikes:0 };
        if (grant.expires > time) {
          result.activeGrants++;
          result.readerSlots += grant.maxReaders ?? 3;
          result.reservedKbps += (1 + (grant.maxReaders ?? 3)) * (grant.maxIngressKbps ?? 2000);
        } else if (active) result.expiredOnline++;
        if (same && sample.source && sample.source === prior.source && grant.maxIngressKbps &&
          Number.isSafeInteger(sample.bytes) && Number.isSafeInteger(prior.bytes) && sample.bytes >= prior.bytes && time > prior.at) {
          // An estimate from engine counters, not a byte-precise traffic shaper.
          const kbps = (sample.bytes - prior.bytes) * 8 / (time - prior.at);
          sample.strikes = kbps > grant.maxIngressKbps * 1.25 ? prior.strikes + 1 : 0;
          if (sample.strikes >= 3) result.sustainedOvershoots++;
        }
        history.set(path,sample);
        if (!cleanup || active || !same || prior.idleSince === null || !Number.isSafeInteger(lastAuthorizedAt)) continue;
        const threshold = sample.wasActive ? stoppedMs : unusedMs;
        if (time - Math.max(sample.idleSince,lastAuthorizedAt) < threshold) continue;
        // Verify a fresh engine sample and the unchanged grant/activity fence
        // before any action. An admission since the first sample wins.
        if (!isIdle(await mediaStatus.path(path))) continue;
        if (!grants.revokeIdle(path, generation, lastAuthorizedAt)) continue;
        result.idleRevoked++;
        history.delete(path);
      }
      // Explicit revocations and idle removals use the same persistent,
      // bounded retry queue. Never delete a newly reissued path.
      for (const item of grants.retiredConfigs().slice(0,8)) {
        try {
          if (await mediaStatus.dropIdleConfig(item.path,item.maxReaders,()=>!grants.snapshot().some(g=>g.path===item.path))) grants.finishCleanup(item.path,item.maxReaders);
        } catch { /* Retry during a later review, not a blocking API request. */ }
      }
      result.configCleanupPending=grants.retiredConfigs().length;
      const existing = new Set(rows.map(g=>g.path));
      for (const path of history.keys()) if (!existing.has(path)) history.delete(path);
      report(result);
      return result;
    } finally { running = false; }
  };
}
