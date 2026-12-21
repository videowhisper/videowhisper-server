import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const STREAM = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const MEDIA_PATH = /^[mn]-[a-f0-9]{24}-[a-z0-9][a-z0-9-]{0,31}$/;
const MAX_GRANTS = 1000;

export function mediaPath(account, stream, engine) {
  const namespace = createHash('sha256').update(account).digest('hex').slice(0, 24);
  return `${engine === 'mediamtx' ? 'm' : 'n'}-${namespace}-${stream}`;
}

export function safeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function openGrants(file, signingKey, now = Date.now, maxActive = MAX_GRANTS, capacity = null) {
  if (!Number.isInteger(maxActive) || maxActive < 1 || maxActive > MAX_GRANTS) throw new Error('Invalid active grant limit');
  if (capacity && (!Number.isSafeInteger(capacity.maxReaderSlots) || capacity.maxReaderSlots < 1 ||
      !Number.isSafeInteger(capacity.maxReservedKbps) || capacity.maxReservedKbps < 1)) throw new Error('Invalid reserved capacity limit');
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { version: 1, grants: [] };
  if (saved.version !== 1 || !Array.isArray(saved.grants) || saved.grants.length > MAX_GRANTS) {
    throw new Error('Invalid grant store');
  }
  if (saved.retired !== undefined && (!Array.isArray(saved.retired) || saved.retired.length > MAX_GRANTS ||
      !saved.retired.every(g=>MEDIA_PATH.test(g.path) && g.path.startsWith('m-') && Number.isInteger(g.maxReaders) && g.maxReaders>=1 && g.maxReaders<=16))) throw new Error('Invalid retired path store');
  if (saved.hardStops !== undefined && (!Array.isArray(saved.hardStops) || saved.hardStops.length > MAX_GRANTS ||
      !saved.hardStops.every(g => g && typeof g.account === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(g.account) && MEDIA_PATH.test(g.path) &&
        g.path === mediaPath(g.account, g.path.slice(27), 'mediamtx') && /^[a-f0-9-]{36}$/.test(g.generation) && Number.isInteger(g.readers) && g.readers >= 1 && g.readers <= 16 &&
        Number.isInteger(g.kbps) && g.kbps >= 256 && g.kbps <= 136000))) throw new Error('Invalid pending media stop store');
  let records = new Map(saved.grants.map(grant => [grant.path, grant]));
  let retired = new Map((saved.retired ?? []).map(item=>[item.path,item]));
  let hardStops = new Map((saved.hardStops ?? []).map(item => [item.path,item]));
  if (hardStops.size !== (saved.hardStops ?? []).length || [...hardStops.keys()].some(path => records.has(path))) throw Error('Conflicting pending media stop');
  if ([...records.values()].filter(g=>g.engine==='mediamtx' && g.maxReaders!==undefined).length + retired.size > MAX_GRANTS) throw Error('Managed path store exceeds bounded capacity');
  const touched = new Map([...records].map(([path]) => [path, now()]));
  const reservation = grant => ({ readers: grant.maxReaders ?? 3, kbps: (1 + (grant.maxReaders ?? 3)) * (grant.maxIngressKbps ?? 2000) });
  function retire(next, grant) {
    if (grant.engine === 'mediamtx' && grant.maxReaders !== undefined) next.set(grant.path,{path:grant.path,maxReaders:grant.maxReaders});
    if (next.size>MAX_GRANTS) throw Error('Retired media path cleanup required');
  }

  function commit(next, nextRetired = retired, nextHardStops = hardStops) {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ version: 1, grants: [...next.values()], retired:[...nextRetired.values()], ...(nextHardStops.size ? {hardStops:[...nextHardStops.values()]} : {}) }), { flag: 'wx', mode: 0o600, flush: true });
      renameSync(temporary, file);
      records = next;
      retired = nextRetired;
      hardStops = nextHardStops;
      for (const path of touched.keys()) if (!records.has(path)) touched.delete(path);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  function token(grant, scope) {
    return createHmac('sha256', signingKey)
      .update(JSON.stringify(['v1', grant.path, grant.generation, grant.expires, scope]))
      .digest('base64url');
  }

  function lookup(path) {
    const grant = records.get(path);
    return grant?.expires > now() ? grant : null;
  }

  // One controller owns all reservations. Extensions supply live and
  // closing allocations synchronously, including during restart recovery.
  let reservations;
  const total = (ordinary, extra, closing) => [...[...ordinary, ...extra].map(reservation), ...closing].reduce(
    (a,b) => ({readers:a.readers+b.readers,kbps:a.kbps+b.kbps}),{readers:0,kbps:0});
  function canReserve(account, policy, active = [...records.values()].filter(g => g.expires > now())) {
    const extra = reservations?.() ?? [];
    const closing = [...hardStops.values()];
    const count = [...active, ...closing, ...extra].filter(grant => grant.account === account).length;
    if (count >= policy.maxStreams || active.length + closing.length + extra.length >= maxActive) return false;
    if (extra.some(g => g.account === account && count >= g.maxStreams)) return false;
    if (capacity) {
      const used = total(active,[...extra,policy],closing);
      if (!(used.readers <= capacity.maxReaderSlots && used.kbps <= capacity.maxReservedKbps)) return false;
    }
    return true;
  }

  return {
    // Take one synchronous, anonymous snapshot using the admission budget.
    // Include all engines and allocations awaiting durable cleanup.
    capacitySnapshot() {
      const time = now(), active = [...records.values()].filter(g => g.expires > time);
      const extra = reservations?.() ?? [], closing = [...hardStops.values()];
      const {readers,kbps} = total(active,extra,closing);
      if (![readers,kbps].every(n => Number.isSafeInteger(n) && n >= 0)) throw Error('Invalid capacity snapshot');
      return {activeGrants:active.length, extensionHolds:extra.length, hardStopPending:closing.length,
        usedAllocations:active.length + extra.length + closing.length, readerSlots:readers, reservedKbps:kbps};
    },
    attachReservations(provider) {
      if (reservations || typeof provider !== 'function') throw Error('Invalid capacity provider');
      reservations = provider;
    },
    canReserve(account, policy) { return canReserve(account, policy); },
    issue(account, engine, stream, policy, deadline = Infinity) {
      if (deadline <= now()) return null;
      const path = mediaPath(account, stream, engine);
      if (hardStops.has(path)) return null;
      const active = new Map([...records].filter(([, grant]) => grant.expires > now()));
      const nextRetired=new Map(retired);
      for (const [oldPath,old] of records) if (!active.has(oldPath) && oldPath!==path) retire(nextRetired,old);
      const prior = active.get(path);
      if (prior?.expires > deadline) return null;
      if (!prior) {
        if (!canReserve(account, policy, [...active.values()])) return null;
        // Reserve room for every active managed configuration to retire,
        // so a full cleanup queue can never prevent an authorized revoke.
        if (engine==='mediamtx' && policy.maxReaders!==undefined && !nextRetired.has(path) &&
            nextRetired.size+[...active.values()].filter(g=>g.engine==='mediamtx'&&g.maxReaders!==undefined).length>=MAX_GRANTS) return null;
      }
      // Do not widen/narrow the allocation of an already admitted broadcast.
      // A replacement plan applies at the next grant, after stop or expiry.
      if (prior && (prior.maxReaders !== policy.maxReaders || prior.maxIngressKbps !== policy.maxIngressKbps)) {
        // Privacy narrowing must still deny future admissions even when a
        // capacity change cannot be applied to an existing broadcast.
        if (prior.publicPlayback && !policy.publicPlayback) { active.delete(path);retire(nextRetired,prior);commit(active,nextRetired); }
        return null;
      }
      let grant = prior;
      if (!grant || grant.publicPlayback !== policy.publicPlayback) {
        grant = {
          path, account, engine, publicPlayback: policy.publicPlayback,
          issuedAt: now(), expires: Math.min(deadline, now() + 1000 * policy.leaseSeconds), generation: randomUUID(),
          ...(policy.maxReaders === undefined ? {} : { maxReaders: policy.maxReaders, maxIngressKbps: policy.maxIngressKbps }),
        };
        active.set(path, grant);
        nextRetired.delete(path);
        commit(active,nextRetired);
      }
      touched.set(path, now());
      return {
        path, expiresAt: new Date(grant.expires).toISOString(),
        publishToken: token(grant, 'publish'),
        ...(grant.publicPlayback ? {} : { playbackToken: token(grant, 'read') }),
        publicPlayback: grant.publicPlayback,
        ...(grant.maxReaders === undefined ? {} : { maxReaders: grant.maxReaders, maxIngressKbps: grant.maxIngressKbps }),
      };
    },

    revoke(account, engine, stream) {
      const path = mediaPath(account, stream, engine);
      if (!records.has(path)) return;
      const next = new Map(records);
      const nextRetired=new Map(retired);retire(nextRetired,records.get(path));
      next.delete(path);
      commit(next,nextRetired);
      touched.delete(path);
    },

    // Atomically revoke admission and remember the bounded, exact generation
    // until the media engine confirms its sessions have stopped. Failed
    // cleanup or a controller restart cannot reissue the same path early.
    beginHardStop(account, stream) {
      const path = mediaPath(account, stream, 'mediamtx');
      if (hardStops.has(path)) return hardStops.get(path).account === account ? { ...hardStops.get(path) } : null;
      const grant = records.get(path);
      if (!grant || grant.account !== account || grant.engine !== 'mediamtx') return null;
      if (hardStops.size >= MAX_GRANTS) throw Error('Pending media stop cleanup required');
      const item = {path, account, generation:grant.generation, ...reservation(grant)};
      const next = new Map(records), nextRetired = new Map(retired), nextHardStops = new Map(hardStops);
      retire(nextRetired, grant); next.delete(path); nextHardStops.set(path,item);
      commit(next,nextRetired,nextHardStops); touched.delete(path);
      return {...item};
    },
    pendingHardStops() { return [...hardStops.values()].map(item => ({...item})); },
    finishHardStop(path, generation) {
      if (records.has(path) || hardStops.get(path)?.generation !== generation) return false;
      const next = new Map(hardStops); next.delete(path); commit(records,retired,next); return true;
    },

    authorize(engine, scope, path, supplied) {
      const grant = lookup(path);
      if (!grant || grant.engine !== engine) return null;
      if ((scope === 'read' && grant.publicPlayback) || safeEqual(supplied, token(grant, scope))) {
        touched.set(path, now());
        return grant;
      }
      return null;
    },
    // Internal only; callers may show aggregate counts, never grant records.
    snapshot() { return [...records.values()].map(g => ({ ...g, lastAuthorizedAt: touched.get(g.path) ?? now() })); },
    revokeIdle(path, generation, observedLastAuthorizedAt) {
      const grant = records.get(path);
      if (!grant || grant.generation !== generation || touched.get(path) !== observedLastAuthorizedAt) return false;
      const next = new Map(records), nextRetired=new Map(retired);retire(nextRetired,grant);next.delete(path);commit(next,nextRetired);touched.delete(path);return true;
    },
    retiredConfigs() { return [...retired.values()].map(item=>({...item})); },
    finishCleanup(path, readers) {
      if (records.has(path) || retired.get(path)?.maxReaders!==readers) return false;
      const next=new Map(retired);next.delete(path);commit(records,next);return true;
    },
  };
}
