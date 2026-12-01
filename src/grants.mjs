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

export function openGrants(file, signingKey, now = Date.now, maxActive = MAX_GRANTS) {
  if (!Number.isInteger(maxActive) || maxActive < 1 || maxActive > MAX_GRANTS) throw new Error('Invalid active grant limit');
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { version: 1, grants: [] };
  if (saved.version !== 1 || !Array.isArray(saved.grants) || saved.grants.length > MAX_GRANTS) {
    throw new Error('Invalid grant store');
  }
  let records = new Map(saved.grants.map(grant => [grant.path, grant]));

  function commit(next) {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ version: 1, grants: [...next.values()] }), { flag: 'wx', mode: 0o600, flush: true });
      renameSync(temporary, file);
      records = next;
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

  return {
    issue(account, engine, stream, policy) {
      const path = mediaPath(account, stream, engine);
      const active = new Map([...records].filter(([, grant]) => grant.expires > now()));
      const prior = active.get(path);
      if (!prior) {
        const count = [...active.values()].filter(grant => grant.account === account).length;
        if (count >= policy.maxStreams || active.size >= maxActive) return null;
      }
      let grant = prior;
      if (!grant || grant.publicPlayback !== policy.publicPlayback) {
        grant = {
          path, account, engine, publicPlayback: policy.publicPlayback,
          expires: now() + 1000 * policy.leaseSeconds, generation: randomUUID(),
        };
        active.set(path, grant);
        commit(active);
      }
      return {
        path, expiresAt: new Date(grant.expires).toISOString(),
        publishToken: token(grant, 'publish'),
        ...(grant.publicPlayback ? {} : { playbackToken: token(grant, 'read') }),
        publicPlayback: grant.publicPlayback,
      };
    },

    revoke(account, engine, stream) {
      const path = mediaPath(account, stream, engine);
      if (!records.has(path)) return;
      const next = new Map(records);
      next.delete(path);
      commit(next);
    },

    authorize(engine, scope, path, supplied) {
      const grant = lookup(path);
      if (!grant || grant.engine !== engine) return null;
      if (scope === 'read' && grant.publicPlayback) return grant;
      return safeEqual(supplied, token(grant, scope)) ? grant : null;
    },
  };
}
