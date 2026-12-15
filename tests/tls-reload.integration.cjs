'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createRequire } = require('node:module');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { createServer } = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const { X509Certificate } = require('node:crypto');

const core = resolve(process.env.VWS_TEST_CORE || '');
if (!process.env.VWS_TEST_CORE) throw Error('Use a disposable prepared core');
const { io } = createRequire(join(core, 'package.json'))('socket.io-client');
const sleep = n => new Promise(r => setTimeout(r,n));
const fingerprint = bytes => new X509Certificate(bytes).fingerprint256.replace(/:/g,'').toLowerCase();

test('real signaling HTTPS/WSS: reject partial update, hot reload, retain sessions and roll back', { timeout: 35000 }, async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'vws-tls-reload-'));
  const prefix = join(dir,'active'), token = 'synthetic-only-tls-fixture';
  const clients = []; let child;
  const callback = createServer((req,res) => {
    req.resume(); req.on('end',()=>{res.setHeader('content-type','application/json'); res.end(JSON.stringify({login:true,conference:{version:1,room:'Meeting',role:'guest',maxParticipants:4,expires:Math.floor(Date.now()/1000)+60}}));});
  });
  try {
    for (const n of ['old','new']) {
      const p=join(dir,n);
      if (process.env.VWS_TLS_FIXTURE) for (const ext of ['.key','.crt']) fs.copyFileSync(join(process.env.VWS_TLS_FIXTURE,n+ext),p+ext);
      else execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',p+'.key','-out',p+'.crt','-days','4','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost'],{stdio:'ignore'});
      fs.copyFileSync(p+'.crt',p+'.pem');
    }
    const ca=['old','new'].map(n=>fs.readFileSync(join(dir,n+'.crt')));
    const [old,newer]=ca.map(fingerprint);
    function install(n,suffixes=['.crt','.pem','.key']) {
      for (const ext of suffixes) { fs.copyFileSync(join(dir,n+ext),prefix+ext+'.next'); fs.renameSync(prefix+ext+'.next',prefix+ext); }
    }
    install('old');
    callback.listen(0,'127.0.0.1');await once(callback,'listening');
    child=spawn(process.execPath,['server.js'],{cwd:core,env:{PATH:process.env.PATH,NODE_ENV:'production',PORT:'33943',LISTEN_ADDRESS:'127.0.0.1',CERTIFICATE:prefix,STATIC_ACCOUNT:'demo.example',STATIC_TOKEN:token,STATIC_LOGIN:`http://127.0.0.1:${callback.address().port}`,API_KEY:'fixture-api-only',CONFERENCE_ENABLED:'1',WEBRTC_PROBE_DISABLED:'1',DB_HOST:'',STATS_SPOOL_DIR:dir},stdio:'ignore'});
    const request = () => new Promise((ok,no)=>{const r=https.get('https://localhost:33943/',{ca,agent:false,timeout:2000},res=>{let b='';res.on('data',v=>b+=v);res.on('end',()=>{try{assert.equal(res.statusCode,200);ok(JSON.parse(b).certificate);}catch(e){no(e);}});});r.on('error',no);r.on('timeout',()=>r.destroy(Error('timeout')));});
    const peer=()=>new Promise((ok,no)=>{const s=tls.connect({host:'127.0.0.1',port:33943,servername:'localhost',ca},()=>{ok(s.getPeerCertificate().fingerprint256.replace(/:/g,'').toLowerCase());s.end();});s.on('error',no);s.setTimeout(2000,()=>s.destroy(Error('timeout')));});
    async function until(predicate){for(let i=0;i<80;i++){try{const s=await request();if(predicate(s))return s;}catch{}await sleep(100);}throw Error('status not reached');}
    const initial=await until(s=>s.fingerprintSha256===old);assert.equal(initial.reloadSupport,'sighup-v1');assert.equal(await peer(),old);
    const connect=(ns,auth)=>new Promise((ok,no)=>{const s=io('https://localhost:33943'+ns,{ca,transports:['websocket'],reconnection:false,auth,timeout:2500});clients.push(s);s.once('connect',()=>ok(s));s.once('connect_error',no);});
    const legacy=await connect('',{token});const conf=await connect('/conference',{account:'demo.example',user:'fixture',pin:'fixture'});
    const joinRoom=async()=>{const p=new Promise((ok,no)=>{const timeout=setTimeout(()=>{conf.off('roomUpdate',listener);no(Error('roomJoin missing'));},2500);function listener(v){if(v.type==='roomJoin'){clearTimeout(timeout);conf.off('roomUpdate',listener);ok(v);}}conf.on('roomUpdate',listener);});conf.emit('roomJoin',{room:'Meeting'});assert.equal((await p).type,'roomJoin');};
    await joinRoom();const identities=[legacy.id,conf.id];let disconnects=0;for(const s of [legacy,conf])s.on('disconnect',()=>disconnects++);
    const assertSessions=()=>{assert.equal(child.exitCode,null);assert.equal(disconnects,0);assert.deepEqual([legacy.id,conf.id],identities);assert(legacy.connected&&conf.connected);};
    install('new',['.crt','.pem']);assert.equal((await request()).fingerprintSha256,old);child.kill('SIGHUP');
    await until(s=>s.reload.lastResult==='rejected'&&s.reload.attempts===1);assert.equal(await peer(),old);assertSessions();
    install('new');child.kill('SIGHUP');await until(s=>s.fingerprintSha256===newer&&s.reload.successes===1);assert.equal(await peer(),newer);assertSessions();assert((await connect('',{token})).connected);
    conf.emit('roomLeave',{room:'Meeting'});await sleep(200);await joinRoom();assertSessions();
    install('old');child.kill('SIGHUP');await until(s=>s.fingerprintSha256===old&&s.reload.successes===2);assert.equal(await peer(),old);assertSessions();
  } finally {clients.forEach(s=>s.disconnect());callback.close();if(child&&child.exitCode===null){const p=once(child,'exit');child.kill('SIGTERM');await p;}fs.rmSync(dir,{recursive:true,force:true});}
});
