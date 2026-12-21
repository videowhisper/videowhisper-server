import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { streamingServers } from '../src/server.mjs';
import { webinarAuthorizer, webinarJournal } from '../src/webinars.mjs';

const path = 'vww-' + 'a'.repeat(64);
const now = Date.parse('2026-12-01T18:00:00Z');
const token = action => '12.3.' + action + '.' + (now / 1000 + 25) +
  '.12345678-2222-4222-8222-123456789012.' + 'a'.repeat(64);
const input = { action: 'read', path, protocol: 'webrtc', token: token('read') };
const endpoint = 'https://site.test/wp-json/videowhisper-webinars/v1/media-auth';
const expiry = { expireAt: new Date(now + 60000).toISOString() };
const mediaStatus = { closeWebinar: async () => {} };
const tracked = { ...expiry, monitor:'12.' + (now/1000+60) + '.' + 'c'.repeat(64) };
const clock = () => now;
const response = data => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });

test('fixed endpoint and host settings reject unsupported URLs', () => {
  for (const url of ['http://site.test/wp-json/videowhisper-webinars/v1/media-auth',
    endpoint + '?other=yes', endpoint + '#frag', endpoint.replace('site.test', 'user@site.test'),
    'https://site.test/wp-json/wp/v2/posts']) {
    assert.throws(() => webinarAuthorizer(url), /fixed HTTPS/);
  }
  assert.equal(webinarAuthorizer(''), null);
  assert.doesNotThrow(() => webinarAuthorizer('http://127.0.0.1/?rest_route=/videowhisper-webinars/v1/media-auth', { mediaStatus, allowInsecureLoopback: true }));
});

test('only allowlisted callback receives a minimal path/action/grant, and the deadline is bounded', async () => {
  const authorize = webinarAuthorizer(endpoint, { mediaStatus, now: clock, lookup: async (target, options) => {
    assert.equal(target.href, endpoint);
    assert.equal(options.redirect, 'error');
    assert.equal(options.method, 'POST');
    assert.deepEqual(JSON.parse(options.body), { ...input, track:"v1" });
    return response(tracked);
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
    assert.equal(await webinarAuthorizer(endpoint, { mediaStatus, now: clock, lookup })(input), null);
  }
});

test('unconfigured webinars are denied while legacy media and API authorization take their normal routes', async () => {
  for (const enabled of [false, true]) {
    const calls = [];
    const authorizeWebinar = enabled ? webinarAuthorizer(endpoint, { mediaStatus, now: clock, lookup: async () => response(tracked) }) : null;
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

test('monitoring needs the private API and an event-bound, distinct proof', async () => {
  assert.throws(() => webinarAuthorizer(endpoint), /private MediaMTX API/);
  for (const result of [expiry, {...tracked,monitor:tracked.monitor.replace('12.', '22.')},
    {...tracked,expireAt:new Date(now+61000).toISOString()}, {...tracked,monitor:input.token}]) {
    const auth = webinarAuthorizer(endpoint, {mediaStatus,now:clock,lookup:async()=>response(result)});
    assert.equal(await auth(input), null);
  }
});

test('one live check for all viewers, pending admission cannot outlive End, slot held until verified', async () => {
  let late, ended = false, checks = 0, closed = 0, stale;
  const auth = webinarAuthorizer(endpoint, {
    now: clock, mediaStatus: { async closeWebinar(p) {
      assert.equal(p, path);
      if (++closed === 1) throw Error('partial inventory');
    }},
    lookup: async (_,options) => {
      const data=JSON.parse(options.body);
      if (data.action==='status') {
        checks++;
        assert.deepEqual(data,{path,action:'status',protocol:'webrtc',monitor:tracked.monitor});
        return response({active:!ended});
      }
      if (late) return new Promise(resolve=>{stale=resolve;});
      return response(tracked);
    }
  });
  const next={...input,path:'vww-'+'b'.repeat(64)};
  assert.deepEqual(await auth(input),expiry);
  assert.deepEqual(await auth(input),expiry);
  await Promise.all([auth.check(),auth.check()]);
  assert.equal(checks,1);
  assert.equal(await auth(next),null);
  late=true;
  const waiting=auth(input);
  ended=true;
  await assert.rejects(auth.check(), /partial inventory/);
  assert.equal(await auth(next),null);
  assert.equal(await auth(input),null);
  await auth.check();
  assert.equal(closed,2);
  stale(response(tracked));
  assert.equal(await waiting,null);
  late=false;
  assert.deepEqual(await auth(next),expiry);
});

test('one temporary failure is tolerated, a recovered monitor resets the count, two misses close',async()=>{
  let failed=true;
  const closed=[];
  const auth=webinarAuthorizer(endpoint,{now:clock,mediaStatus:{closeWebinar:async p=>closed.push(p)},
    lookup:async(_,opt)=>{
      if(JSON.parse(opt.body).action!=='status')return response(tracked);
      if(failed)throw Error('offline');
      return response({active:true});
    }});
  await auth(input);await auth.check();failed=false;await auth.check();
  failed=true;await auth.check();assert.deepEqual(closed,[]);
  await auth.check();assert.deepEqual(closed,[path]);
  await auth.check();assert.deepEqual(closed,[path]);
});

test('expired events close without a successful callback and explicit denial closes immediately',async()=>{
  for (const expired of [true,false]){
    let t=now,checks=0;
    const closed=[];
    const auth=webinarAuthorizer(endpoint,{now:()=>t,mediaStatus:{closeWebinar:async p=>closed.push(p)},
      lookup:async(_,opt)=>{
        if(JSON.parse(opt.body).action!=='status')return response(tracked);
        checks++;return new Response('',{status:403});
      }});
    await auth(input);
    if(expired)t+=60000;
    await auth.check();
    assert.deepEqual(closed,[path]);
    assert.equal(checks,expired?0:1);
  }
});

test('restart recovery only closes the authenticated pending path and never persists viewer data',async t=>{
  const fs=await import('node:fs'),os=await import('node:os');
  const dir=fs.mkdtempSync(os.tmpdir()+'/vww-test-');
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=dir+'/state.webinar';
  const journal=webinarJournal(file,Buffer.alloc(32,1));
  assert.equal(journal.load(),null);
  const closed=[];
  const connect=()=>webinarAuthorizer(endpoint,{mediaStatus:{closeWebinar:async p=>closed.push(p)},
    journal,now:clock,lookup:async()=>response(tracked)});
  const first=connect();
  assert.deepEqual(await first(input),expiry);
  const saved=fs.readFileSync(file,'utf8');
  assert.equal(fs.statSync(file).mode&0o777,0o600);
  assert.deepEqual(Object.keys(JSON.parse(saved)),['path','signature']);
  assert.throws(()=>webinarJournal(file,Buffer.alloc(32,2)).load());
  const second=connect();
  assert.equal(await second(input),null);
  await second.check();
  assert.equal(journal.load(),null);
  assert.deepEqual(closed,[path]);
  assert.deepEqual(await second(input),expiry);
});


test('external reservations and pending hard stops consume shared grant capacity',async t=>{
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {openGrants}=await import('../src/grants.mjs');
  const dir=mkdtempSync(join(tmpdir(),'vw-slots-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const store=openGrants(join(dir,'grants.json'),Buffer.alloc(32),clock,2,
    {maxReaderSlots:4,maxReservedKbps:7200});
  const cap={maxStreams:1,maxReaders:2,maxIngressKbps:1200,leaseSeconds:300,publicPlayback:false};
  const held=[{account:'a',...cap}];
  store.attachReservations(()=>held);
  assert.throws(()=>store.attachReservations(()=>[]));
  assert.equal(store.issue('a','mediamtx','test',{...cap,maxStreams:2}),null);
  assert.equal(store.canReserve('b',{...cap,maxIngressKbps:1201}),false);
  assert.ok(store.issue('b','mediamtx','test',cap));
  const stop=store.beginHardStop('b','test');
  assert.equal(store.canReserve('c',cap),false);
  assert.ok(store.finishHardStop(stop.path,stop.generation));
  assert.ok(store.canReserve('c',cap));
});

test('read-only engine inspection limits fields and rejects partial inventory',async t=>{
  const {createServer}=await import('node:http');
  const {mediaMTXStatus}=await import('../src/mediamtx.mjs');
  const row={name:'all_others',maxReaders:3,overridePublisher:false,record:false};
  let count=1;
  const server=createServer((req,res)=>{
    assert.equal(req.method,'GET');
    assert.equal(req.url,'/v3/config/paths/list?itemsPerPage=100');
    res.end(JSON.stringify({items:[{...row,unused:'omit'}],itemCount:count}));
  }).listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await once(server,'listening');
  const status=mediaMTXStatus('http://127.0.0.1:'+server.address().port,Buffer.alloc(32));
  await assert.rejects(status.webinarPath('unknown'));
  assert.deepEqual(await status.readerLimits(),[row]);
  count=2;
  await assert.rejects(status.readerLimits(),/Incomplete/);
});

test('server window applies to a signed longer schedule independently of seats', async () => {
  const end = now + 4 * 3600000;
  const item = {expireAt:new Date(end).toISOString(), monitor:'12.'+end/1000+'.'+'d'.repeat(64)};
  const config = {mediaStatus, now:clock, lookup:async()=>response(item)};
  const admit = maxWindowSeconds => webinarAuthorizer(endpoint, {...config,maxWindowSeconds})(input);
  assert.equal(await admit(undefined), null);
  assert.equal(await admit('14399'), null);
  for (const n of ['14400',0,'0']) assert.deepEqual(await admit(n), {expireAt:item.expireAt});
  for (const n of [-1,1.5,'',false,'off','1e9']) assert.throws(()=>admit(n),/window/);
  const mismatch = {...item,monitor:tracked.monitor};
  assert.equal(await webinarAuthorizer(endpoint, {...config,maxWindowSeconds:0,lookup:async()=>response(mismatch)})(input),null);
});
