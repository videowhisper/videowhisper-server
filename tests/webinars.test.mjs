import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { streamingServers } from '../src/server.mjs';
import { webinarAuthorizer } from '../src/webinars.mjs';

const path = 'vww-' + 'a'.repeat(64);
const now = Date.parse('2026-12-01T18:00:00Z');
const token = action => '12.3.' + action + '.' + (now / 1000 + 25) +
  '.12345678-2222-4222-8222-123456789012.' + 'a'.repeat(64);
const input = { action: 'read', path, protocol: 'webrtc', token: token('read') };
const endpoint = 'https://site.test/wp-json/videowhisper-webinars/v1/media-auth';
const expiry = { expireAt: new Date(now + 60000).toISOString() };
const clock = () => now;
const response = data => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });

test('fixed endpoint and host settings reject unsupported URLs', () => {
  for (const url of ['http://site.test/wp-json/videowhisper-webinars/v1/media-auth',
    endpoint + '?other=yes', endpoint + '#frag', endpoint.replace('site.test', 'user@site.test'),
    'https://site.test/wp-json/wp/v2/posts']) {
    assert.throws(() => webinarAuthorizer(url), /fixed HTTPS/);
  }
  assert.equal(webinarAuthorizer(''), null);
  assert.doesNotThrow(() => webinarAuthorizer('http://127.0.0.1/?rest_route=/videowhisper-webinars/v1/media-auth', { allowInsecureLoopback: true }));
});

test('only allowlisted callback receives a minimal path/action/grant, and the deadline is bounded', async () => {
  const authorize = webinarAuthorizer(endpoint, { now: clock, lookup: async (target, options) => {
    assert.equal(target.href, endpoint);
    assert.equal(options.redirect, 'error');
    assert.equal(options.method, 'POST');
    assert.deepEqual(JSON.parse(options.body), input);
    return response(expiry);
  } });
  assert.deepEqual(await authorize({ ...input, ip: '192.0.2.1', id: 'private-test-session', url: 'https://other.invalid' }), expiry);
  for (const invalid of [{ path: path + '1' }, { path: 'vww-' + 'b'.repeat(64) }, { action: 'publish' }, { protocol: 'rtmp' },
    { token: token('read').replace(String(now / 1000 + 25), String(now / 1000)) }]) {
    assert.equal(await authorize({ ...input, ...invalid }), null);
  }
});

test('denial, timeout/transport failure, oversized response and excessive expiry fail closed', async () => {
  for (const lookup of [async () => new Response('', { status: 403 }),
    async () => { throw new Error('offline'); }, async () => response({ padding: 'x'.repeat(2000) }),
    async () => response({ expireAt: new Date(now + 4 * 60 * 60 * 1000).toISOString() })]) {
    assert.equal(await webinarAuthorizer(endpoint, { now: clock, lookup })(input), null);
  }
});

test('unconfigured webinars are denied while legacy media and API authorization take their normal routes', async () => {
  for (const enabled of [false, true]) {
    const calls = [];
    const authorizeWebinar = enabled ? webinarAuthorizer(endpoint, { now: clock, lookup: async () => response(expiry) }) : null;
    const grants = { authorize(...args) { calls.push(args); return { expires: now + 60000 }; } };
    const servers = streamingServers({ grants, readAccount: () => null, endpoints: {}, mediaStatus: { token: 'control-api-test-key' }, authorizeWebinar });
    servers.callbacks.listen(0, '127.0.0.1');
    await once(servers.callbacks, 'listening');
    const base = 'http://127.0.0.1:' + servers.callbacks.address().port + '/internal/mediamtx/auth';
    const post = data => fetch(base, { method: 'POST', body: JSON.stringify(data) });
    try {
      const webinar = await post(input);
      assert.equal(webinar.status, enabled ? 200 : 401);
      if (enabled) assert.deepEqual(await webinar.json(), expiry);
      assert.equal(calls.length, 0);
      assert.equal((await post({ action: 'api', token: 'control-api-test-key' })).status, 204);
      assert.equal((await post({ action: 'api', token: 'wrong', path })).status, 401);
      assert.equal((await post({ ...input, path: 'm-' + 'b'.repeat(24) + '-legacy', token: 'legacy-test-key' })).status, 200);
      assert.deepEqual(calls, [['mediamtx', 'read', 'm-' + 'b'.repeat(24) + '-legacy', 'legacy-test-key']]);
    } finally {
      await new Promise(resolve => servers.callbacks.close(resolve));
    }
  }
});
