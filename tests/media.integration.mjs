import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

const { chromium } = await import(pathToFileURL(process.env.VWS_PLAYWRIGHT));
const accountToken = (await readFile(process.env.VWS_LAB_TOKEN_FILE, 'utf8')).trim();
const control = 'http://127.0.0.1:9490/v1/streams';
const authority = { Authorization: `Bearer ${accountToken}`, 'Content-Type': 'application/json' };
const account = process.env.VWS_LAB_ACCOUNT || 'demo.example';
const checkExpiry = process.env.VWS_LAB_EXPECT_EXPIRY === '1';
const checkCapacity = process.env.VWS_LAB_EXPECT_CAPACITY === '1';
const checkCleanup = process.env.VWS_LAB_EXPECT_IDLE_CLEANUP === '1';
const request = JSON.stringify({ account, engine: 'mediamtx', stream: 'browser-fixture' });
const issued = await fetch(control, { method: 'POST', headers: authority, body: request });
assert.equal(issued.status, 200);
const stream = await issued.json();
assert.equal(stream.publicPlayback, true);
assert.equal(stream.encoderStatus, true);
if (checkCapacity) {
  assert.equal(stream.maxReaders,1);
  assert.equal(stream.maxIngressKbps,1000);
  assert.equal((await fetch(control,{method:'POST',headers:authority,body:JSON.stringify({account,engine:'mediamtx',stream:'second-fixture'})})).status,409);
}
async function encoderStatus(token, body = request) {
  return fetch(control + '/status', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body,
  });
}
assert.equal((await encoderStatus(accountToken)).status, 403);
assert.equal((await encoderStatus(stream.publishToken, JSON.stringify({ account, engine: 'mediamtx', stream: 'different' }))).status, 403);
assert.equal((await (await encoderStatus(stream.publishToken)).json()).receiving, false);

const fixture = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>VideoWhisper media test</title><body></body>');
});
fixture.listen(9488, '127.0.0.1');
await once(fixture, 'listening');
let browser;
try {
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.VWS_CHROMIUM,
    args: ['--autoplay-policy=no-user-gesture-required', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  const host = await browser.newPage();
  const guest = await browser.newPage();
  const extraGuest = checkCapacity ? await browser.newPage() : null;
  for (const page of [host, guest,...(extraGuest?[extraGuest]:[])]) {
    await page.goto('http://127.0.0.1:9488');
    await page.evaluate(() => {
      window.connect = async (url, token, publishing) => {
        const pc = new RTCPeerConnection();
        const video = document.createElement('video');
        video.muted = true;
        video.autoplay = true;
        document.body.append(video);
        pc.ontrack = event => {
          video.srcObject ??= new MediaStream();
          video.srcObject.addTrack(event.track);
          void video.play().catch(() => {});
        };
        let timer;
        let microphone;
        if (publishing) {
          const canvas = document.createElement('canvas');
          canvas.width = 320;
          canvas.height = 180;
          const context = canvas.getContext('2d');
          let frame = 0;
          timer = setInterval(() => {
            context.fillStyle = '#152536';
            context.fillRect(0, 0, 320, 180);
            context.fillStyle = '#55c8a1';
            context.fillRect(frame++ % 280, 40, 40, 80);
          }, 33);
          const tracks = canvas.captureStream(30);
          microphone = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
          tracks.addTrack(microphone.getAudioTracks()[0]);
          for (const track of tracks.getTracks()) pc.addTrack(track, tracks);
        } else {
          pc.addTransceiver('video', { direction: 'recvonly' });
          pc.addTransceiver('audio', { direction: 'recvonly' });
        }
        await pc.setLocalDescription(await pc.createOffer());
        await new Promise((resolve, reject) => {
          if (pc.iceGatheringState === 'complete') return resolve();
          const timeout = setTimeout(() => reject(Error('ICE gather timed out')), 5000);
          pc.addEventListener('icegatheringstatechange', () => {
            if (pc.iceGatheringState === 'complete') {
              clearTimeout(timeout);
              resolve();
            }
          });
        });
        const headers = { 'Content-Type': 'application/sdp' };
        if (token) headers.Authorization = 'Bearer ' + token;
        const response = await fetch(url, { method: 'POST', headers, body: pc.localDescription.sdp });
        const end = async () => {
          clearInterval(timer);
          microphone?.getTracks().forEach(track => track.stop());
          pc.close();
        };
        if (response.status !== 201) {
          await end();
          return response.status;
        }
        const session = new URL(response.headers.get('Location'), url).href;
        await pc.setRemoteDescription({ type: 'answer', sdp: await response.text() });
        window.finish = async () => {
          const result = await fetch(session, { method: 'DELETE', headers: token ? { Authorization: 'Bearer ' + token } : {} });
          await end();
          return result.status;
        };
        window.sample = async () => {
          const direction = publishing ? 'outbound-rtp' : 'inbound-rtp';
          const framesKey = publishing ? 'framesEncoded' : 'framesDecoded';
          const bytesKey = publishing ? 'bytesSent' : 'bytesReceived';
          const reports = Array.from((await pc.getStats()).values()).filter(stat => stat.type === direction);
          return {
            connection: pc.connectionState,
            ice: pc.iceConnectionState,
            video: reports.filter(stat => stat.kind === 'video').reduce((total, stat) => total + (stat[framesKey] || 0), 0),
            audio: reports.filter(stat => stat.kind === 'audio').reduce((total, stat) => total + (stat[bytesKey] || 0), 0),
          };
        };
        return response.status;
      };
    });
  }
  assert.equal(await host.evaluate(url => window.connect(url, 'invalid-publish-token', true), stream.whipURL), 401);
  assert.equal(await host.evaluate(data => window.connect(data.whipURL, data.publishToken, true), stream), 201);
  async function advancing(page) {
    const baseline = await page.evaluate(() => window.sample());
    let stats = baseline;
    for (let attempt = 0; attempt < 60; attempt++) {
      stats = await page.evaluate(() => window.sample());
      if (stats.video > baseline.video + 6 && stats.audio > baseline.audio + 300) return stats;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    throw new Error('Expected advancing audio and video RTP: ' + JSON.stringify({ baseline, stats }));
  }
  await advancing(host);
  const proof = await encoderStatus(stream.publishToken);
  assert.equal(proof.status, 200);
  assert.deepEqual(await proof.json(), { receiving: true, whipURL: stream.whipURL, whepURL: stream.whepURL });
  let playbackStatus = 404;
  for (let attempt = 0; attempt < 10 && playbackStatus === 404; attempt++) {
    playbackStatus = await guest.evaluate(url => window.connect(url, null, false), stream.whepURL);
    if (playbackStatus === 404) await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert.equal(playbackStatus, 201);
  const [encoded, decoded] = await Promise.all([advancing(host), advancing(guest)]);
  if (checkCapacity) {
    const denied = await extraGuest.evaluate(url=>window.connect(url,null,false),stream.whepURL);
    assert.ok(denied >= 400 && denied < 600, 'honor the exact one-reader cap');
    await advancing(guest);
  }
  if (checkExpiry) {
    const waitMs = Date.parse(stream.expiresAt) - Date.now();
    assert.ok(waitMs > 0 && waitMs < 35000, 'Use an isolated account with a 30-second lease');
    await new Promise(resolve => setTimeout(resolve, waitMs + 1000));
    const final = await guest.evaluate(() => window.sample());
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.deepEqual(await guest.evaluate(() => window.sample()), final);
    assert.equal(await host.evaluate(data => window.connect(data.whipURL, data.publishToken, true), stream), 401);
    console.log(JSON.stringify({ encoded, decoded, expired: true }));
  } else {
    if(checkCleanup) await new Promise(resolve=>setTimeout(resolve,12000));
    const guestDelete = await guest.evaluate(() => window.finish());
    if (checkCapacity) {
      assert.equal(await extraGuest.evaluate(url=>window.connect(url,null,false),stream.whepURL),201);
      await advancing(extraGuest);
      assert.ok([200,204].includes(await extraGuest.evaluate(()=>window.finish())));
    }
    const hostDelete = await host.evaluate(() => window.finish());
    assert.ok([200, 204].includes(guestDelete));
    assert.ok([200, 204].includes(hostDelete));
    assert.equal((await (await encoderStatus(stream.publishToken)).json()).receiving, false);
    if(checkCleanup) await new Promise(resolve=>setTimeout(resolve,75000));
    else assert.equal((await fetch(control, { method: 'DELETE', headers: authority, body: request })).status, 204);
    assert.equal((await encoderStatus(stream.publishToken)).status, 403);
    assert.equal(await host.evaluate(data => window.connect(data.whipURL, data.publishToken, true), stream), 401);
    console.log(JSON.stringify({ encoded, decoded, guestDelete, hostDelete, revoked: true, oneReaderLimit:checkCapacity, autoIdleCleanup:checkCleanup }));
  }
} finally {
  await browser?.close();
  await new Promise(resolve => fixture.close(resolve));
  await fetch(control, { method: 'DELETE', headers: authority, body: request }).catch(() => {});
}
