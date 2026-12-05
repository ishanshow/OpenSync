# OpenSync — Watch videos together

A Firefox extension that synchronizes video playback and adds real-time chat across Netflix, Prime Video, Disney+ Hotstar, YouTube, and embedded players on other sites.

## Features

- **Synchronized playback** — play, pause, seek, buffering, and periodic drift correction
- **Real-time chat** — chat with everyone in the room
- **Six-character room codes** — no accounts, no passwords
- **Host transfer** — the room keeps working when the host refreshes or disconnects
- **Host-controlled video changes** — only the host can move the room to a different video
- **Cross-platform joins** — a room can move between supported platforms
- **Global Mode** — sync a video inside an embedded/iframe player on arbitrary sites

## Quick start

### 1. Run the sync server

```bash
cd server
npm install
npm test
npm start
```

The server listens on `ws://localhost:3000` and exposes `GET /health`.

Environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP/WebSocket port |
| `OPEN_SYNC_DEBUG` | `0` | Set to `1` for verbose protocol/chat/URL logs |
| `OPEN_SYNC_RECONNECT_GRACE_MS` | `30000` | Navigation/reconnect grace period |
| `OPEN_SYNC_READY_TIMEOUT_MS` | `15000` | Maximum wait for all clients to load a new video |
| `OPEN_SYNC_EMPTY_ROOM_TTL_MS` | `120000` | Empty-room cleanup delay |
| `OPEN_SYNC_ROOM_TTL_MS` | `14400000` | Maximum stale-room lifetime |

Without `OPEN_SYNC_DEBUG=1`, the server logs room lifecycle and errors only. Chat text and video URLs are not logged.

### 2. Load the extension in Firefox

1. Open `about:debugging` → **This Firefox**.
2. Click **Load Temporary Add-on…**.
3. Select `manifest.json` from this repository.

### 3. Use OpenSync

1. Open a video on a supported site (or any site with a video for Global Mode).
2. Click the OpenSync toolbar icon.
3. Pick the platform and click **Create Room**.
4. Share the six-character room code.
5. Friends paste the code and click **Join**.

When a room is created on a video page, joiners on another page are redirected to that video. Cross-origin redirects are restricted to the room's registered platform domain; anything else appears as a clickable link instead of an automatic navigation.

## Project structure

```text
OpenSync/
├── manifest.json
├── background.js            # event page, tab identity, session cleanup
├── build.ps1                # AMO zip builder (explicit allowlist)
├── popup/
│   ├── popup.html
│   ├── popup.css
│   └── popup.js
├── content/
│   ├── content.js           # orchestration, navigation, room flow
│   ├── videoController.js   # video detection/control
│   ├── platformControllers.js
│   ├── websocketClient.js
│   ├── overlay.js
│   └── overlay.css
├── lib/
│   └── protocol.js
├── icons/
├── server/
│   ├── index.js
│   ├── package.json
│   └── test/server.test.js
└── test/test.html           # manual browser test page
```

## Remote sync

The extension defaults to `wss://opensync.onrender.com`. To use your own server:

1. Deploy `server/` (Render root directory: `server`; start command: `npm start`).
2. Share the `wss://` URL. For local development, expose it with `ngrok http 3000` and use the `wss://…` forwarding URL.
3. Paste the URL into the popup's server field. `http://` and `https://` inputs are normalized to `ws://` and `wss://`.

Everyone in the room must use the same server URL.

## Privacy and data collection

OpenSync has no accounts and no analytics. To provide sync it transmits the following to the configured WebSocket server and to other room participants:

- display name and chat messages
- the current page URL and room state
- playback events (play, pause, seek, playback position, playback rate)

Firefox 142+ shows this in the extension's data-collection consent prompt. The manifest declares `browsingActivity`, `personalCommunications`, `personallyIdentifyingInfo`, and `websiteActivity`. Self-host the server if you need full control over that data.

## Building for addons.mozilla.org

1. Update `version` in `manifest.json` and the badge in `popup/popup.html`.
2. Run:

```powershell
.\build.ps1
```

This creates `OpenSync-vX.Y.Z.zip` containing only the extension allowlist. PowerShell's `Compress-Archive` is not used because it produces backslash paths.

Validate before uploading:

```bash
npx web-ext lint
```

## Testing

```bash
cd server
npm test
```

The server tests cover duplicate display names, URL-change/readiness handshakes, host transfer, host reconnection, room switching cleanup, and malformed payloads.

## Troubleshooting

| Issue | Solution |
|---|---|
| “Could not connect to server” | Check the server URL and that it uses `ws://` or `wss://`; use `wss://` for HTTPS pages. |
| Video not syncing | Ensure the video is playing in the tab that joined the room; use the overlay **Sync** button for a one-shot resync. |
| Autoplay blocked | Click the “Click to start synced playback” prompt, or press play in the player. |
| Room shows Offline | Open the room tab or check the server; use **Leave Room** before creating a new room. |
| Global Mode cannot find the video | The embedded player must be a direct child frame with a visible video longer than 30 seconds. |

## License

MIT. See [LICENSE](LICENSE).
