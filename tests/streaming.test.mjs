import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { accountReader } from '../src/accounts.mjs';
import { openGrants } from '../src/grants.mjs';
import { streamingServers } from '../src/server.mjs';

const account = 'demo.example';
const credential = 'fixture-account-secret';
const policy = { enabled: true, engines: ['mediamtx', 'nginx'], maxStreams: 2, publicPlayback: false, leaseSeconds: 60 };

test('CRM grants require a matching account, explicitly enabled policy, and a successful response', async () => {
  const read = accountReader({
    crmURL: 'https://crm.example.test/settings',
    fetchResource: async (url, options) => {
      assert.equal(url.origin, 'https://crm.example.test');
      assert.equal(options.redirect, 'error');
      assert.equal(JSON.parse(options.body).token, credential);
      return Response.json({ settings: { vwsAccount: 'DEMO.example', streamingMedia: policy } });
    },
  });
  assert.equal((await read(account, credential)).maxStreams, 2);
  assert.equal(await read('other.example', credential), null);
  const denied = accountReader({
    crmURL: 'https://crm.example.test/settings',
    fetchResource: async () => new Response('', { status: 403 }),
  });
  assert.equal(await denied(account, credential), null);
  const paused = accountReader({
    crmURL: 'https://crm.example.test/settings',
    fetchResource: async () => Response.json({ settings: { vwsAccount: account, streamingMedia: policy, lifecycle: { state: 'paused' } } }),
  });
  assert.equal(await paused(account, credential), null);
  assert.throws(() => accountReader({ crmURL: 'http://crm.example.test/settings' }), /HTTPS/);
  let requests = 0;
  const pilot = accountReader({
    crmURL: 'https://crm.example.test/settings', crmAccount: account, crmPolicyField: 'sitePilot',
    fetchResource: async () => {
      requests++;
      return Response.json({ settings: { vwsAccount: account, sitePilot: policy } });
    },
  });
  assert.equal(await pilot('other.example', credential), null);
  assert.equal(requests, 0);
  assert.equal((await pilot(account, credential)).maxStreams, 2);
  assert.equal(requests, 1);
});

test('aggregate grant ceiling is independent of per-account plan limits', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'vws-cap-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'grants.json');
  const key = Buffer.alloc(32, 3);
  const store = openGrants(file, key, Date.now, 1);
  assert.ok(store.issue(account, 'mediamtx', 'one', policy));
  assert.equal(store.issue('other.example', 'mediamtx', 'two', policy), null);
  assert.ok(store.issue(account, 'mediamtx', 'one', policy));
  store.revoke(account, 'mediamtx', 'one');
  assert.ok(store.issue('other.example', 'mediamtx', 'two', policy));
  assert.throws(() => openGrants(file, key, Date.now, 0), /limit/);
});

test('account sessions isolate actions, engines and paths, survive restart, and expire or revoke', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'vws-auth-'));
  const file = join(directory, 'grants.json');
  const localFile = join(directory, 'accounts.json');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tokenSha256 = createHash('sha256').update(credential).digest('hex');
  await writeFile(localFile, JSON.stringify({
    [account]: { tokenSha256, streamingMedia: policy },
    'guest.example': { tokenSha256, streamingMedia: { ...policy, publicPlayback: true } },
  }));
  let clock = Date.now();
  const key = Buffer.alloc(32, 8);
  const grants = openGrants(file, key, () => clock);
  const { control, callbacks } = streamingServers({
    grants, readAccount: accountReader({ localFile }),
    endpoints: { mediamtx: path => ({ whipURL: `https://media.test/${path}/whip` }), nginx: () => ({}) },
  });
  for (const server of [control, callbacks]) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }
  t.after(() => Promise.all([control, callbacks].map(server => new Promise(resolve => server.close(resolve)))));
  const post = (server, route, data, headers = {}, method = 'POST') => fetch(`http://127.0.0.1:${server.address().port}${route}`, {
    method, headers, ...(data === undefined ? {} : { body: typeof data === 'string' ? data : JSON.stringify(data) }),
  });
  const headers = { Authorization: `Bearer ${credential}` };
  const issue = (engine, stream, owner = account, method) => post(control, '/v1/streams', { account: owner, stream, engine }, headers, method);
  assert.equal((await post(control, '/internal/mediamtx/auth', {})).status, 404);
  assert.equal((await issue('mediamtx', 'bad/path')).status, 400);
  assert.equal((await issue('mediamtx', 'demo', 'forged.example')).status, 403);
  const m = await (await issue('mediamtx', 'demo')).json();
  const n = await (await issue('nginx', 'demo')).json();
  assert.deepEqual(await (await issue('mediamtx', 'demo')).json(), m);
  assert.equal((await issue('mediamtx', 'over-limit')).status, 409);
  const auth = (action, path, token) => post(callbacks, '/internal/mediamtx/auth', { protocol: 'webrtc', path, action, token });
  const allowed = await auth('publish', m.path, m.publishToken);
  assert.equal(allowed.status, 200);
  assert.equal((await allowed.json()).expireAt, m.expiresAt);
  assert.equal((await auth('read', m.path, m.publishToken)).status, 401);
  assert.equal((await auth('publish', m.path, m.playbackToken)).status, 401);
  assert.equal((await auth('publish', n.path, n.publishToken)).status, 401);
  const reloaded = openGrants(file, key, () => clock);
  assert.ok(reloaded.authorize('mediamtx', 'read', m.path, m.playbackToken));
  const guest = await (await issue('mediamtx', 'demo', 'guest.example')).json();
  assert.notEqual(guest.path, m.path);
  assert.equal((await auth('read', guest.path)).status, 200);
  assert.equal((await auth('publish', guest.path, m.publishToken)).status, 401);
  const rtmp = (path, token) => post(callbacks, '/internal/nginx/publish', new URLSearchParams({ app: 'ingest', name: path, mediaToken: token }).toString());
  assert.equal((await rtmp(n.path, n.publishToken)).status, 200);
  assert.equal((await rtmp(n.path, m.publishToken)).status, 401);
  const segment = (path, token, suffix = 'index.mpd') => post(callbacks, '/internal/nginx/read', undefined, {
    'X-Original-URI': `/dash/${path}/${suffix}`, Authorization: `Bearer ${token}`,
  }, 'GET');
  assert.equal((await segment(n.path, n.playbackToken)).status, 200);
  assert.equal((await segment(n.path, n.playbackToken, '../other.mpd')).status, 401);
  assert.equal((await segment(n.path, n.publishToken)).status, 401);
  assert.equal((await issue('mediamtx', 'demo', account, 'DELETE')).status, 204);
  assert.equal((await auth('publish', m.path, m.publishToken)).status, 401);
  clock += 60_001;
  assert.equal((await rtmp(n.path, n.publishToken)).status, 401);
  assert.equal((await auth('read', guest.path)).status, 401);
});
