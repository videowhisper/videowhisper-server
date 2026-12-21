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

For scheduled WordPress webinars, use the [webinar adapter](#optional-wordpress-webinars) and the separate Webinars plugin. The general streaming account and the Conference signaling URL alone do not enable a webinar.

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

Check that the containers are running with `docker compose --env-file "$lab/lab.env" ps`. For a busy Docker host, use an available private subnet in a local Compose override if the default address pools are exhausted. The controller needs writable storage at `/var/lib/vws`. If a stream request returns HTTP 503, check free space on the Docker volume and service health before changing credentials.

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
- Optional private media leases: for an account with `publicPlayback: false`, a `POST /v1/streams` may specify `leaseEndsAt` as an absolute Unix time in milliseconds, within the next hour. The grant cannot outlast either this deadline or the account's lease. With the private MediaMTX Control API available, a `DELETE` body with `hardStop: true` also terminates that stream's active WebRTC publisher/readers. A successful response means scope-specific engine cleanup was confirmed. If cleanup cannot be confirmed, the old credentials remain revoked and the path and its reserved capacity remain unavailable until the bounded retry succeeds. Do not retry by issuing a different credential for the same path or expose the private Control API publicly.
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
| Video Conference Free | Same WebRTC signaling URL and named account; the Conference host supplies the signed participant/room callback claims. Follow the [core Free conference guide](https://github.com/videowhisper/videowhisper-webrtc/blob/v2026.12.19/docs/free-conference.md). No separate conference daemon. |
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

For a WordPress dashboard, we recommend [Live Support Tickets CRM](https://wordpress.org/plugins/live-support-tickets/). It lets you assign accounts to plans, set room and connection limits, review recorded signaling usage and control stream grants on your own server. The WordPress plugin works on its own. Skip this setup for the local-file demo.

1. For persistent accounts and usage, configure the [signaling core](https://github.com/videowhisper/videowhisper-webrtc) with a dedicated private MySQL database. Set `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` and `DB_PASSWORD` in the signaling environment, remove demo static credentials and start signaling to create its tables. Keep the database private. Back up existing data first.
2. Install and activate the plugin. In **Support CRM → Settings → Accounts**, connect that database and set the secure WebRTC URL. In **Account plans**, choose `roomParticipants` and, if needed, `connections` with `strictMediaConnections`. Assign the plan to a dedicated account owned by a confirmed contact. Review usage in account statistics after signaling activity. These statistics are separate from active media grants.
3. For media grants, publish the controller behind HTTPS on the signaling hostname. In WordPress, set `define( 'VWS_STREAMING_MEDIA_CONTROL_URL', 'https://stream.example.org/v1/streams' );` in `wp-config.php` using your own hostname. Review registration and consent settings before enabling **Remote Connect API**. Set the plan’s `streamingMedia` JSON as shown below. Leave it unset on the account to inherit the plan, narrow it with another complete policy, or set `{"enabled":false}` to deny. Keep the policy and controller URL out of client push lists.
4. In the controller environment, unset `VWS_LOCAL_ACCOUNTS_FILE`, set `VWS_CRM_SETTINGS_URL=https://wordpress.example.org/wp-json/video-live-support/v1/remote/settings` using your WordPress hostname, and keep the default `VWS_CRM_POLICY_FIELD=streamingMedia`. For one account, set `VWS_CRM_ACCOUNT` to its lowercase name. Recreate the controller with the new environment.
5. Use the grant example above with that account, its server-side token and your HTTPS controller. Check that the selected engine works, then revoke the test grant. Keep account tokens out of browsers and logs.

In the manual plan JSON editor, use the following object. In the individual `streamingMedia` field, enter only the inner object.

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

### Optional WordPress webinars

In the WordPress Webinars plugin, open **Webinars → Setup** when available to copy your site callback and set the public media address. A dedicated MediaMTX endpoint can also use the plugin callback directly. Conference uses the separate signaling service. The Free webinar integration supports free reservations and does not settle tickets.

Set `VWS_WEBINAR_CALLBACK_URL` to the exact HTTPS `/wp-json/videowhisper-webinars/v1/media-auth` URL of one operator-approved WordPress site. Plain-permalink sites can use their exact `?rest_route=/videowhisper-webinars/v1/media-auth` URL. Existing managed media and signaling credentials do not configure this integration. For admission the adapter sends the webinar path, scope, protocol, short-lived grant and monitor request to the selected site. The site validates the grant against the current event and seat. A local development callback may use loopback HTTP when the existing loopback development mode is explicitly enabled.

The optional `VWS_WEBINAR_MAX_WINDOW_SECONDS` setting controls how far ahead the scheduled end may be at admission. The default 10800 preserves the three-hour safety window. Set a larger integer for longer events or 0 to rely on the verified schedule alone. The server still checks the calendar deadline and monitor. This is separate from the viewer count configured in MediaMTX and the number of seats in WordPress.

Keep MediaMTX pointed at the controller's existing private authorization listener. The adapter admits one webinar at a time for the approved site. The included MediaMTX configuration limits its separate `vww-` path to six readers. For an existing managed configuration, merge that path rule instead of replacing existing settings. Configure the webinar site's exact browser origin in the ICE/proxy deployment and enter the public media HTTPS base in the WordPress plugin. Leaving the callback unset keeps webinar admission closed and preserves existing media routes. The scheduled expiry applies to admitted sessions. Paid seats require a separate entitlement layer. Keep the example at six readers for initial testing. The stop controller rejects partial inventories, more than 100 sessions across the engine or more than 17 sessions on one path. For larger events, qualify a suitable controller and load test it first.

**Use Webinars 0.1.5 or later with the monitor callback before enabling this controller.** Leave the private MediaMTX API reachable only by the controller. A missing monitor or missing control capability prevents admission. One monitor checks the configured WordPress callback every two seconds for the whole active event. It sends a separate read-only proof, exact event path and WebRTC protocol. Ending, withdrawing or resetting the event, explicit denial, two consecutive failed checks or the deadline close the path. Only the matching WebRTC sessions are removed. A failed or incomplete inventory holds the slot for retry. The controller persists only the path and its MAC beside the private grants file with a .webinar suffix, using the same single-writer rules. After a controller restart it disconnects that path before allowing reuse. Participants in an event still live on WordPress can reconnect. Do not rotate the signing key or move this storage while sessions exist. While the controller or MediaMTX control API is offline, early disconnection may be delayed. MediaMTX still enforces the original expiry. Verify both the callback and early disconnection before selling a hosted service.

### Embedding a webinar adapter

A server embedding this controller may pass a trusted `createWebinarAuthorizer` factory as the second argument to `start(env, {createWebinarAuthorizer})`. Choose one adapter. The built-in single-site callback stays available without a factory. A factory requires the private media API, receives the same grant store and supplies an authorization function with an optional monitor lifecycle. Keep all control code and its keys on the server.

Extensions can attach a single synchronous source of active and closing allocations via `grants.attachReservations`. Each allocation includes account, maxStreams, maxReaders and maxIngressKbps. Call `grants.canReserve` immediately before recording a new allocation and hold capacity until confirmed teardown. The adapter owns restart recovery. Use the read-only reader limit snapshot to verify preinstalled policy. Changing engine path configuration inside a media admission callback can stall the publisher.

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

Video Conference Free uses the same WebRTC signaling core, including its `/conference` namespace. There is no separate conference server. Enable `CONFERENCE_ENABLED=1` and follow the core's [Free conference guide](https://github.com/videowhisper/videowhisper-webrtc/blob/v2026.12.19/docs/free-conference.md) for a trusted site callback; its existing Free room policy is unchanged. For a manual build, run `scripts/prepare-core.mjs` into a new directory and then `scripts/server-tls-reload.mjs` against that directory. The generated `branding-runtime-manifest.json` and `tls-runtime-manifest.json` record the adaptations separately from the verified upstream manifest. The distribution identifies itself as **VideoWhisper Server** on the root status endpoint; the reported version still identifies the pinned signaling core.

### Processes and security monitoring

| Process | When it runs |
| --- | --- |
| `node server.js` | HTTPS/WebSocket signaling for webcam apps and Conference Free, when the optional `signaling` profile or native signaling core is running. |
| `node src/server.mjs` | Media grants and private authorization callbacks. Runs for the lifetime of the media control service. |
| `nginx` master and workers | RTMP ingest and HLS/DASH delivery when nginx-rtmp is enabled. |
| `mediamtx` (usually `/mediamtx` in the container) | WHIP/WHEP and WebRTC media when MediaMTX is enabled. |
| `turnserver` | Optional Coturn STUN/TURN relay. A relay operated elsewhere adds no process to this host. |

Compose may also show container-runtime and supervisor processes on the host. A native install may use systemd or PM2. Long-running servers are expected to exceed generic process-age thresholds. Compare elapsed time with CPU time, resident memory and the service's own health before making an exception.

With CSF/LFD, verify the live executable, command and service identity first. Use an exact `cmd:` entry in `/etc/csf/csf.pignore` when a known command repeatedly trips process tracking. For example, an install whose actual command is `/usr/bin/node /srv/example-streaming/server.js` can use `cmd:/usr/bin/node /srv/example-streaming/server.js`. Use the live arguments as seen by LFD, including relative script paths if the service uses them. Load the change through the installed LFD service's supported restart procedure. That process exception also suppresses other LFD process checks for the match. Keep independent CPU, memory and service monitoring, and avoid exemptions for all Node processes, service users or container runtimes. Apply the same service or command scope in other security tools.

A MediaMTX virtual-memory alert can report a much higher number than either
resident memory (RSS) or the service's cgroup memory usage. Compare all three
and check for restarts or OOM events before adding an exception. For a native
bridge with its own root-owned binary and a service account without write access,
verify the path in `/proc/<PID>/exe` and use an exact entry such as
`exe:/opt/example-camera-bridge/mediamtx`. Use the path seen by the host
monitor. Keep the service or container resource limits and remove the entry
when retiring the bridge. The exception changes LFD process tracking. Open
network ports separately according to the listeners below.

### Firewall and port reference

The Docker Compose examples bind published ports to `127.0.0.1`. Remote clients should reach only the HTTPS proxy and media or relay listeners required by the workflows you enable.

| Traffic | Default or example | Change it in |
| --- | --- | --- |
| HTTPS/WSS signaling | Native TCP `3000`. Compose loopback TCP `9492`. A public TLS proxy can use TCP `443`. | Core environment `PORT` and `LISTEN_ADDRESS`, `signaling.environment` and `signaling.ports` in [`compose.yml`](compose.yml), and the reverse proxy listener. |
| HLS/DASH playback | Public HTTPS typically TCP `443`. Compose loopback TCP `9480` → nginx TCP `8080`. | TLS vhost, `listen` and browser origin in [`deploy/nginx.conf`](deploy/nginx.conf), and `nginx.ports` in Compose. Set `VWS_SEGMENT_URL` to the reachable HTTPS base. |
| RTMP ingest | nginx TCP `1935`. Compose loopback TCP `9435` → `1935`. For remote encoders prefer a dedicated terminating RTMPS listener on a chosen TCP port. | nginx `rtmp` `listen`, Compose host mapping and any TLS terminator. Set `VWS_RTMP_URL` to the advertised encoder address. Restrict ingest to approved sources where practical. |
| WHIP/WHEP HTTP and direct WebRTC media | Local TCP `9489` → MediaMTX `8889`, plus direct media UDP `8189`. Typically expose the authorized WHIP/WHEP routes behind TCP `443`. | `webrtcAddress`, `webrtcLocalUDPAddress`, `webrtcLocalTCPAddress` (if enabled), `webrtcAdditionalHosts` and origins in [`deploy/mediamtx.yml`](deploy/mediamtx.yml) or its `MTX_` environment overrides. Update the Compose port mappings and `VWS_WEBRTC_URL` to match. |
| Coturn, if self-hosted | TCP/UDP `3478`, TCP `5349` for TURN/TLS, UDP `5349` only if DTLS is enabled, and the configured UDP relay range (Coturn defaults to `49152–65535`). | `turnserver.conf` selected by the service, using `listening-port`, `tls-listening-port`, `min-port`, `max-port` and any alternate listeners. Set the same reachable endpoints in the clients' ICE configuration. [Coturn defaults](https://github.com/coturn/coturn/blob/master/examples/etc/turnserver.conf) |
| Control and callbacks | TCP `9490` media grants (loopback or trusted network), TCP `9491` ingest/auth callbacks and TCP `9997` MediaMTX Control API (private only). | `VWS_CONTROL_PORT`/`VWS_CONTROL_HOST`, `VWS_CALLBACK_PORT`/`VWS_CALLBACK_HOST`, Compose bindings, MediaMTX `apiAddress`/`authHTTPAddress`, nginx callback URLs and `VWS_MEDIAMTX_API_URL`. Proxy only intended authenticated grant routes when a remote WordPress backend needs them. |
| Optional database | MariaDB/MySQL TCP `3306`, private, or the database's configured local transport. | Core `DB_HOST` and `DB_PORT` in the signaling environment, and the database server's listener or socket. The Compose lab disables the database. |

In CSF, review `TCP_IN`, `UDP_IN`, `TCP_OUT` and `UDP_OUT` in `/etc/csf/csf.conf`, plus the corresponding IPv6 lists if IPv6 is deployed. Open ports only on the interface and for the sources that need them. Account for outbound DNS to your resolver, HTTPS to the configured site/CRM callbacks, the optional private database destination, and the selected ICE/relay traffic in both directions. If you change ports behind NAT, update the mapping and advertised ICE addresses together. Check the effective listeners, host firewall, cloud firewall and Docker's published mappings. Bind private services explicitly because Docker can forward published ports through its own rules. Test each enabled workflow from another network, including forced TURN when offered, and confirm external attempts to reach the private control listeners are denied. [MediaMTX WebRTC networking](https://mediamtx.org/docs/features/webrtc-specific-features)

### Certificates and renewal (Free signaling)

Set `CERTIFICATE` to an absolute file prefix, for example `/etc/videowhisper/tls/server` (without a suffix). Provide `server.crt` (leaf certificate for your public DNS name), `server.pem` (leaf followed by the issuing intermediate chain) and `server.key` (matching private key). In Compose the path is inside the mounted certificates directory. Mount the directory, not individual files, so atomic replacements are visible inside the container. Use a trusted CA and check the DNS names, expiry, full chain and matching key before startup. Keep the key outside webroots, mode 0600 for a single service or 0640 with an explicitly reviewed service group; never make it world-readable or publish it in a repository or environment file.

In builds including the TLS reload overlay, the HTTPS status endpoint reports `certificate.reloadSupport: "sighup-v1"` and the currently loaded `fingerprintSha256`. Stage the new key and complete chain, preserve a private rollback copy, verify them independently, atomically replace all three files, then signal **only the exact running signaling process** with `SIGHUP` (or `docker compose kill -s HUP signaling` when Node is the container process). Do not signal an older build without the capability marker; it may exit. New TLS handshakes use the new context while established HTTPS/WSS connections remain open. Invalid or mismatched files are rejected and the loaded context is retained. Verify a fresh trusted TLS handshake, the status fingerprint, unchanged process identity and real WebRTC connectivity. Restore the complete previous set and repeat the signal if needed. The first deployment of the overlay still requires a normal controlled startup/restart.

When HTTPS is served by a WHM/cPanel host, obtain the installed domain certificate, CA chain and key via the owner's authorized control panel or [WHM API](https://api.docs.cpanel.net/openapi/whm/operation/fetch_ssl_certificates_for_fqdns/). AutoSSL renews the web vhost; it does not automatically update unrelated Node, media-proxy or TURN certificate files. Match the candidate to the certificate actually served by the vhost, validate the files locally and install privately. Reload each separate TLS consumer according to its documented procedure (for example graceful NGINX reload; verify the installed Coturn version's certificate-reload support). For MediaMTX behind an HTTPS reverse proxy, renew at the proxy; if MediaMTX terminates TLS itself, independently verify its configured certificate and supported reload path. Test browser playback and TURN after renewal; do not disable certificate verification.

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
`VWS_TEST_CORE=/tmp/prepared-core node --test tests/tls-reload.integration.cjs`
qualifies rejected partial replacement, unchanged established WebSocket IDs,
new trusted TLS handshakes, conference operations and rollback. It uses
disposable synthetic certificates (or `VWS_TLS_FIXTURE` in an offline lab).

The distribution code is GPL-2.0-or-later. The upstream components retain their
own licenses, including [MediaMTX](https://github.com/bluenviron/mediamtx) and
[nginx-rtmp](https://github.com/arut/nginx-rtmp-module).

### Capacity monitoring

The read-only capacity observer counts grants across engines, stops awaiting cleanup and live or closing extension reservations. It takes its final snapshot from the same reservation store used for admission. `activeGrants` counts unexpired ordinary grants, `extensionHolds` counts extension allocations and `usedAllocations` includes both and pending hard stops. Reader slots and reserved kbps are commitments, independent of how many viewers are currently watching. Applications embedding the controller may supply an optional `onCapacity` callback to `start`. It receives an aggregate sample about every ten seconds and null on a failed inventory. Treat a missing or stale report as unknown. Do not base admission on this report.
