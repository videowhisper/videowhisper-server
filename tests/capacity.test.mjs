import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { accountPolicy } from '../src/accounts.mjs';
import { openGrants } from '../src/grants.mjs';
import { mediaCapacityObserver } from '../src/capacity.mjs';

const policy = { enabled:true,engines:['mediamtx'],maxStreams:5,publicPlayback:true,leaseSeconds:600,maxReaders:2,maxIngressKbps:1000 };

test('operator capacity requires both bounded integer limits and reserves global fanout', async t => {
  assert.equal(accountPolicy({...policy,maxIngressKbps:0}),null);
  assert.equal(accountPolicy({...policy,maxReaders:17}),null);
  const {maxIngressKbps,...half}=policy;
  assert.equal(accountPolicy(half),null);
  const dir=await mkdtemp(join(tmpdir(),'vw-media-cap-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'grants.json'), key=Buffer.alloc(32,9);
  const allocate=()=>openGrants(file,key,Date.now,10,{maxReaderSlots:4,maxReservedKbps:6000});
  let g=allocate();
  const a=g.issue('a.example','mediamtx','one',policy);
  assert.ok(a && a.maxReaders===2 && a.maxIngressKbps===1000);
  assert.deepEqual(g.issue('a.example','mediamtx','one',policy),a);
  assert.ok(g.issue('b.example','mediamtx','two',policy));
  assert.equal(g.issue('a.example','mediamtx','three',policy),null);
  assert.equal(g.issue('a.example','mediamtx','one',{...policy,maxReaders:3}),null);
  g=allocate();assert.equal(g.issue('c.example','mediamtx','another',policy),null);
  // Privacy tightening never leaves the old public grant available.
  assert.equal(g.issue('a.example','mediamtx','one',{...policy,maxReaders:1,publicPlayback:false}),null);
  assert.equal(g.authorize('mediamtx','read',a.path,''),null);
  assert.ok(g.issue('c.example','mediamtx','another',policy));
});

test('conservative idle cleanup, source-specific bitrate observation and admission race fence', async t => {
  const dir=await mkdtemp(join(tmpdir(),'vw-media-idle-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  let now=1000;const g=openGrants(join(dir,'grants.json'),Buffer.alloc(32,1),()=>now);
  const grant=g.issue('a.example','mediamtx','one',policy);
  let state={name:grant.path,online:true,source:{id:'local-publisher'},inboundBytes:1000,readers:[]};let race=false,cfgDeleted=0;
  const mediaStatus={paths:async()=>state?[state]:[],path:async()=>{if(race)g.authorize('mediamtx','publish',grant.path,grant.publishToken);return state;},
    dropIdleConfig:async(path,readers,check)=>{assert.equal(path,grant.path);assert.equal(readers,2);assert.ok(check());cfgDeleted++;return true;}};
  const review=mediaCapacityObserver({grants:g,mediaStatus,now:()=>now,cleanup:true,unusedMs:500,stoppedMs:100});
  assert.equal((await review()).sustainedOvershoots,0);
  for(let i=0;i<3;i++){now+=1000;state.inboundBytes+=200000;const sample=await review();assert.equal(sample.sustainedOvershoots,i===2?1:0);}
  state={...state,source:{id:'new-publisher'},inboundBytes:1};now+=1000;assert.equal((await review()).sustainedOvershoots,0);
  state=null;now+=1000;assert.equal((await review()).idleRevoked,0);
  race=true;now+=500;assert.equal((await review()).idleRevoked,0);assert.ok(g.snapshot().length===1);
  race=false;now+=500;assert.equal((await review()).idleRevoked,1);assert.equal(cfgDeleted,1);assert.equal(g.snapshot().length,0);
  assert.equal(g.authorize('mediamtx','publish',grant.path,grant.publishToken),null);
});

test('revoked configuration cleanup persists across controller restart and retries safely',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'vw-cleanup-retry-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'grants.json'),key=Buffer.alloc(32,2);let g=openGrants(file,key);
  const a=g.issue('a.example','mediamtx','one',policy);g.revoke('a.example','mediamtx','one');
  g=openGrants(file,key);assert.deepEqual(g.retiredConfigs(),[{path:a.path,maxReaders:2}]);
  let ready=false;
  const mediaStatus={paths:async()=>[],path:async()=>null,dropIdleConfig:async(_path,_cap,check)=>ready&&check()};
  const review=mediaCapacityObserver({grants:g,mediaStatus});
  assert.equal((await review()).configCleanupPending,1);ready=true;
  const b=g.issue('a.example','mediamtx','one',policy);assert.notEqual(b.publishToken,a.publishToken);
  assert.equal((await review()).configCleanupPending,0);assert.ok(g.authorize('mediamtx','publish',b.path,b.publishToken));
  g.revoke('a.example','mediamtx','one');assert.equal((await review()).configCleanupPending,0);
  assert.equal(openGrants(file,key).retiredConfigs().length,0);
});

test('observations include extensions and reserved stops exactly once, including changes while sampling',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'vw-observe-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const g=openGrants(join(dir,'grants.json'),Buffer.alloc(32,8),Date.now,8,{maxReaderSlots:8,maxReservedKbps:16000});
  let holds=[];
  g.attachReservations(()=>holds);
  assert.ok(g.issue('a.example','mediamtx','one',policy));
  g.beginHardStop('a.example','one');
  const mediaStatus={paths:async()=>{
    holds=[{account:'b.example',maxStreams:1,maxReaders:6,maxIngressKbps:1600}];
    return [];
  }};
  const result=await mediaCapacityObserver({grants:g,mediaStatus})();
  assert.equal(result.activeGrants,0);
  assert.equal(result.extensionHolds,1);
  assert.equal(result.hardStopPending,1);
  assert.equal(result.usedAllocations,2);
  assert.equal(result.readerSlots,8);
  assert.equal(result.reservedKbps,14200);
  assert.equal(g.canReserve('c.example',policy),false);
  assert.doesNotMatch(JSON.stringify(result),/example/);
  const [stop]=g.pendingHardStops();
  g.finishHardStop(stop.path,stop.generation);
  assert.equal(g.capacitySnapshot().reservedKbps,11200);
  holds=[];
  assert.equal(g.capacitySnapshot().reservedKbps,0);
});
