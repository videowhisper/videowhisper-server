'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createRequire } = require('node:module');
const { readFileSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createServer } = require('node:http');
const https = require('node:https');

const core = resolve(process.env.VWS_TEST_CORE || '');
const cert = process.env.VWS_TEST_CERTS;
if (!process.env.VWS_TEST_CORE || !cert) throw Error('Set VWS_TEST_CORE and VWS_TEST_CERTS to a disposable prepared core and local test certificate prefix');
const { io } = createRequire(join(core, 'package.json'))('socket.io-client');
const ca = readFileSync(cert + '.pem');
test('database-free static account: real HTTPS, token, site callback and Free conference', { timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vws-static-'));
  const clients = [];
  let child;
  const token = 'synthetic-only-static-fixture-token';
  const callback = createServer((req, res) => {
    let data = ''; req.on('data', x => { data += x; });
    req.on('end', () => {
      const input = JSON.parse(data);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ login: input.pin === 'fixture', conference: { version: 1, room: 'Meeting', role: 'guest', maxParticipants: 4, expires: Math.floor(Date.now()/1000) + 60 } }));
    });
  });
  try {
    callback.listen(0, '127.0.0.1'); await once(callback, 'listening');
    child = spawn(process.execPath, ['server.js'], { cwd: core, env: { PATH: process.env.PATH, NODE_ENV:'production', PORT:'33943', LISTEN_ADDRESS:'127.0.0.1', CERTIFICATE:cert, STATIC_ACCOUNT:'demo.example', STATIC_TOKEN:token, STATIC_LOGIN:`http://127.0.0.1:${callback.address().port}`, API_KEY:'fixture-api-only', CONFERENCE_ENABLED:'1', WEBRTC_PROBE_DISABLED:'1', DB_HOST:'', STATS_SPOOL_DIR:dir }, stdio:'ignore' });
    const request = (path, headers = {}) => new Promise((ok, no) => {
      https.get('https://localhost:33943'+path, { ca, headers, timeout: 2000 }, res => { let data=''; res.on('data', v=>data+=v); res.on('end', ()=>ok({status:res.statusCode, data:()=>JSON.parse(data)})); }).on('error',no);
    });
    let ready;
    for (let n=0;n<75;n++) { try { ready=await request('/health', {'x-api-key':'fixture-api-only'}); if (ready.status===200) break; } catch {} await new Promise(r=>setTimeout(r,100)); }
    assert.equal(ready?.status,200);
    const status=ready.data(); assert.equal(status.database.configured,false); assert.equal(status.accounts.loaded,true); assert.equal(status.accounts.count,1);
    assert.equal((await request('/')).data().server,'VideoWhisper Server');
    const connect = (ns,auth) => new Promise((ok,no)=>{const s=io('https://localhost:33943'+ns,{ca,transports:['websocket'],reconnection:false,auth,timeout:2500});clients.push(s);s.once('connect',()=>ok(s));s.once('connect_error',no);});
    const legacy = await connect('', {token}); assert.equal(legacy.connected,true);
    const named = await connect('', {account:'demo.example',user:'fixture',pin:'fixture'}); assert.equal(named.connected,true);
    await assert.rejects(connect('',{account:'demo.example',user:'fixture',pin:'invalid'}));
    const conf=await connect('/conference',{account:'demo.example',user:'confguest',pin:'fixture'});
    const change=once(conf,'roomUpdate');conf.emit('roomJoin',{room:'Meeting'});assert.equal((await change)[0].type,'roomJoin');
  } finally {
    clients.forEach(s=>s.disconnect()); callback.close();
    if (child && child.exitCode===null) { const finished=once(child,'exit');child.kill('SIGTERM');await finished; }
    rmSync(dir,{recursive:true,force:true});
  }
});
