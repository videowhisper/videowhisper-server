# VideoWhisper Server

A self-hosted streaming distribution for the Free VideoWhisper plugins and browser apps. It uses nginx-rtmp for RTMP ingest and HLS/MPEG-DASH delivery, MediaMTX for WHIP/WHEP, and the pinned VideoWhisper WebRTC core for existing P2P apps. Each media service can run independently.

The Free edition is intended for learning, development, and trying the main workflows of VideoWhisper's free plugins on your own equipment. The existing [VideoWhisper WebRTC](https://github.com/videowhisper/videowhisper-webrtc) repository remains the independently maintained signaling core. This distribution adds media delivery and authorization without copying a second signaling codebase.

| Workflow | Service | Output |
| --- | --- | --- |
| Broadcast from OBS or FFmpeg | nginx-rtmp | HLS and MPEG-DASH |
| Broadcast from Live Shopping or a WHIP encoder | MediaMTX | WHEP playback |
| Video Conference, Webcam and legacy browser apps | Pinned signaling core | Socket.IO signaling, account-scoped conference capacity, WebRTC and optional Coturn |

Free includes the workflows above, local accounts, optional CRM-linked scoped stream grants, and basic media access control. For a managed production installation, capacity planning or help deploying your site: [Streaming plans](https://webrtchost.com/hosting-plans/#Streaming-Only) · [Managed WordPress and streaming hosting](https://site2stream.com/) · [Consultation and support](https://consult.videowhisper.com/).

This distribution uses MediaMTX for public Live Shopping WHIP/WHEP shows (other compatible providers can also be used). The optional signaling core supports private webcam rehearsal and other P2P workflows; a signaling-only installation does not supply WHIP/WHEP or create a media grant. For an OBS-based Live Shopping workflow, use the controller's encoder-status integration and the compatible plugin; publishing still requires the short-lived scoped grant.

## Run a local streaming test

Use Docker Compose and Node 22.14 or later. The loopback stack uses a disposable account.

```sh
lab="$(mktemp -d)"
node scripts/local-account.mjs "$lab"
docker compose --env-file "$lab/lab.env" up -d --build
```

This creates one account `demo.example` for both media and the optional
WebRTC signaling service. Retrieve the private token from `"$lab/demo-token"`.
There is **no CRM account, MySQL installation or multi-account setup required**.
Do not use the generated development profile on an Internet-facing server.

Issue a stream grant. Pass the account token only to the control service. The grant contains the generated path, the selected engine URLs and an expiring media credential. Store the output privately.

```sh
umask 077
curl -fsS http://127.0.0.1:9490/v1/streams \
  -H "Authorization: Bearer $(cat "$lab/demo-token")" \
  -H 'Content-Type: application/json' \
  -d '{"account":"demo.example","engine":"mediamtx","stream":"test-show"}' \
  > "$lab/stream-grant.json"
```

- For MediaMTX, put `whipURL` and `whepURL` in the show editor and use `publishToken` as the studio bearer credential. Leave the publisher username blank. The sample account allows unauthenticated playback. Local WordPress development must support loopback WebRTC URLs and use the configured browser origin.
- For nginx, set OBS's server to `rtmpServer`. Its stream key is `streamKey?mediaToken=publishToken`, substituting both returned values. Use H.264 and AAC with a two-second keyframe interval. Playback uses `hlsURL` and `dashURL`. Restricted clients add the `playbackToken` as a bearer header to every manifest and segment request.
- `DELETE /v1/streams` with the same account authorization and stream body revokes subsequent admissions. nginx checks ongoing publishing every five seconds. MediaMTX sessions already admitted have the original grant's expiration time. Explicit publisher and player session deletion ends a show immediately.
- When a private MediaMTX Control API is configured, issued grants include `encoderStatus: true`. The same stream JSON and its **publish** bearer authorize `POST /v1/streams/status`. It returns the two endpoint URLs and whether MediaMTX observed advancing inbound bytes from the same WebRTC publisher. It does not use the CRM token for status checks. A missing or stopped source returns `receiving: false`. A failed Control API request fails closed.
- Use `docker compose --env-file "$lab/lab.env" down` to stop the test.

For webcam apps, private calls and conferencing, add the signaling profile.
Put a certificate (`tls.crt`, `tls.pem` full chain, `tls.key`) for the server
name your test clients use in `"$lab/certs/"`. Keep the directory private and
give the container's `node` user (UID 1000) read access to these files; the
mount is read-only. For a local-only test use a certificate issued by a CA
trusted by the test browser/device, or a development CA you have explicitly
installed for the lab. Do not ignore certificate warnings. The generated
`signaling.env` contains the same static account/token and an independent API
key. If testing user/PIN login, edit only `STATIC_LOGIN` to the trusted HTTPS
callback provided by the particular app or WordPress plugin.

```sh
docker compose --env-file "$lab/lab.env" --profile signaling up -d --build
curl --cacert "$lab/certs/tls.pem" https://localhost:9492/
```

The callback must be reachable from the signaling container. The database is
disabled in this profile, so durable account statistics/administrative
database operations are unavailable; media and authenticated signaling are
independent. An optional native STUN/TURN diagnostic is disabled in this lab;
actual clients can still use configured ICE servers. Use a valid external
TLS name and TURN for remote-device testing.

### Configure the Free apps

Only give a long-lived token to an administrator or a **private lab** client.
For a public site, use the app's account/user/PIN callback, never put the
account token in downloadable JavaScript or a public `config.json`.

| Target | Connection and setup |
| --- | --- |
| Webcam Streaming WebRTC standalone Broadcast/Play | Private lab: Socket.IO HTTPS/WSS `https://localhost:9492`, `authentication: "token"`, generated token, same channel on broadcaster and player. For a remote deployed server use its trusted TLS name. |
| Webcam CallChat/RandomChat/rooms | Same signaling server, account `demo.example`, `authentication: "pin"`, per-user PIN supplied by your trusted callback. Set `STATIC_LOGIN` and use the app's authenticated host, not a shared account token. |
| Broadcast Live Video, 2Way VideoCalls, Paid Videochat Free on WordPress | In the plugin's manual streaming settings select VideoWhisper WebRTC, enter the HTTPS Socket.IO server, account and generated account token server-side. Copy the plugin's displayed trusted login callback into `STATIC_LOGIN`; restart only your test signaling service. Use a fresh dedicated account for each different site/callback. Use OBS/RTMP or WHIP via a separately issued media path where supported by the plugin. |
| Video Conference Free | Same WebRTC signaling URL and named account; the Conference host supplies the signed participant/room callback claims. Follow the [core Free conference guide](https://github.com/videowhisper/videowhisper-webrtc/blob/v2026.11.29/docs/free-conference.md). No separate conference daemon. |
| Live Shopping Free | In the plugin's Self-hosted settings use the same named account, token and secure signaling address. For the media controller use a trusted HTTPS route to `POST /v1/streams` (the loopback URL is accepted only when WordPress runs on the same host). Public shows use the allocated pair of WHIP/WHEP URLs and the short-lived publisher token; the viewer receives only WHEP. |

Example private browser app configuration (create a private local file and
replace placeholders; do not distribute its token):

```json
{
  "view": "Broadcast",
  "channel": "test-show",
  "videowhisperServer": {
    "socket": "https://localhost:9492",
    "authentication": "token",
    "token": "YOUR_GENERATED_LAB_TOKEN"
  }
}
```

On a WordPress server copy its exact displayed `loginURL` to `STATIC_LOGIN`.
In manual account settings the token belongs to the WordPress backend. The
browser receives the plugin's short-lived user/PIN proof. Test with two
separate authenticated browser sessions. For external media endpoints,
configure the TLS proxy and site's exact allowed origin as described below;
set `VWS_WEBRTC_URL`, `VWS_RTMP_URL`, `VWS_SEGMENT_URL` to the public addresses
instead of the loopback defaults. Do not open the private callback or media
management APIs to the Internet.

## Configure accounts through VideoWhisper CRM

Choose either `VWS_CRM_SETTINGS_URL` or the local account file. For CRM mode,
set a fixed HTTPS VideoWhisper CRM `/wp-json/video-live-support/v1/remote/settings`
URL. Configure its Remote Connect output allowlist to include the non-secret
`streamingMedia` account property. On each account grant only the required engines.
For a single-account test, set `VWS_CRM_ACCOUNT` to its lowercase account name.
Use `VWS_CRM_POLICY_FIELD` to select a dedicated, non-secret property exported by
CRM. The default field is `streamingMedia`.

```json
{
  "streamingMedia": {
    "enabled": true,
    "engines": ["mediamtx", "nginx"],
    "maxStreams": 2,
    "publicPlayback": false,
    "leaseSeconds": 900
  }
}
```

`maxStreams` counts active paths across the selected engines. `leaseSeconds`
can be 30–3600. MediaMTX has a three-reader default per stream. VideoWhisper CRM
receives the submitted account token and the calling product identifier only
when the operator requests provisioning or revocation. The controller uses the
returned account name and policy. It stores the stream grant and never stores
the CRM token or plaintext media credentials. Repeating the same request returns
the same active grant. Use a dedicated account and a different control signing
key for each deployment.

For multi-account evaluation, set `VWS_MAX_ACTIVE_GRANTS` to a bounded aggregate
limit (Compose defaults to 10) and separately monitor CPU, bandwidth and
reader counts. A reduced limit does not forcibly disconnect existing grants;
new paths are declined while capacity is exhausted.

Optional managed MediaMTX capacity policy: add both `maxReaders` (1–16) and
`maxIngressKbps` (128–8000) to a `streamingMedia` policy. A CRM operator may
allow a plan and narrow individual accounts. The controller configures the
exact MediaMTX path's reader limit before admission; the private Control API
must be available. Existing allocations cannot be silently resized; change
policy for a stopped/expired grant. This extension does not apply to nginx
paths. To reserve aggregate capacity, set both `VWS_MAX_READER_SLOTS` and
`VWS_MAX_RESERVED_KBPS`: each stream reserves `(1 + maxReaders) ×
maxIngressKbps` (legacy estimates: 3 readers and 2000 kbps). These are admission
reservations, not measured network usage or combined legacy/P2P accounting.

The engine samples actual ingress counters every 10 seconds for managed
policies; three consecutive samples above 125% of the requested ceiling are
reported as a sustained overshoot, not automatically disconnected. Compatible
Live Shopping clients negotiate a lower payload encoder ceiling, leaving headroom
for protocol overhead. External encoders must be configured by their operator.
`VWS_MEDIA_IDLE_CLEANUP=1` enables conservative cleanup after a stopped stream
has been offline for at least 60 seconds or an unused grant has been idle for
five minutes. A fresh engine sample and unchanged generation/activity are
required. Failed retired-path cleanup is persisted and retried; never expose
the private Control API or use this as a precise bitrate shaper. Keep both
aggregate limits and underlying service-level CPU/memory constraints small
until workload qualification. Existing deployments need no new settings.

## TLS, relay, and legacy signaling

The Compose bindings are for local evaluation. On a server, terminate HTTPS for
the control and playback endpoints and use RTMPS for external ingest. Keep
9491, the nginx callback and the MediaMTX control API private. Limit public ICE
to the required addresses and ports and configure the site's exact origin.
For encoder status, set `VWS_MEDIAMTX_API_URL` to the private API origin,
such as `http://127.0.0.1:9997` or the Compose `http://mediamtx:9997`.
The controller derives a distinct API bearer from its signing key and checks it
through the existing private HTTP authorization callback. Do not publish
9997 or exclude API operations from MediaMTX authorization.
For cross-origin HLS/DASH, update the approved origin in `deploy/nginx.conf`.
When proxying WHIP/WHEP, preserve POST, DELETE, and the session Location header.
Use Coturn where direct ICE fails. MediaMTX supports an external STUN/TURN
configuration, including Coturn credentials. Review private lease and segment
behavior with the actual app before using restricted playback. [MediaMTX networking](https://mediamtx.org/docs/features/webrtc-specific-features)

The optional `signaling` Compose profile builds the pinned Free core. Supply
`VWS_SIGNALING_CERTS` with `tls.crt`, `tls.pem` (certificate chain) and `tls.key`, and
`VWS_SIGNALING_ENV` with the core settings. The profile exposes local port
9492. Use the published core instructions for site callbacks, MySQL,
and Coturn details. [Free signaling repository](https://github.com/videowhisper/videowhisper-webrtc)

Video Conference Free uses the same WebRTC signaling core, including its `/conference` namespace. There is no separate conference server. Enable `CONFERENCE_ENABLED=1` and follow the core's [Free conference guide](https://github.com/videowhisper/videowhisper-webrtc/blob/v2026.11.29/docs/free-conference.md) for a trusted site callback; its existing Free room policy is unchanged. For a manual build, run `scripts/prepare-core.mjs` into a new directory and then `scripts/server-branding.mjs` against that directory. The generated `branding-runtime-manifest.json` records the status-label change separately from the verified upstream manifest. The distribution identifies itself as **VideoWhisper Server** on the root status endpoint; the reported version still identifies the pinned signaling core.

The controller uses a durable local file and one process. The sandbox limits
streams, readers and fragment storage. Provision a separate health, abuse,
bandwidth, rotation, and account-revocation strategy before hosting untrusted
tenants.

## Verify and rebuild

Run `npm test` for account and grant regression checks. The optional
`tests/media.integration.mjs` expects the loopback stack, Playwright Chromium and
`VWS_LAB_TOKEN_FILE` pointing at the disposable token. Set `VWS_PLAYWRIGHT` to
the local Playwright Core `index.mjs` path. It checks real encoded and decoded
audio/video, a denied publisher and session cleanup. `node scripts/prepare-core.mjs /tmp/new-core`
fetches and verifies each source file against the pinned manifest.
Run the status branding test against a separate, freshly verified, unmodified
core directory with `VWS_TEST_CORE=/tmp/raw-core npm run test:branding`.
The database-free HTTPS, callback and Free conference integration test is
`tests/static-signaling.integration.cjs`, with `VWS_TEST_CORE` pointing to the
prepared signaling runtime (with dependencies) and `VWS_TEST_CERTS` pointing
to the prefix of disposable trusted TLS test files.

The distribution code is GPL-2.0-or-later. The upstream components retain their
own licenses, including [MediaMTX](https://github.com/bluenviron/mediamtx) and
[nginx-rtmp](https://github.com/arut/nginx-rtmp-module).
