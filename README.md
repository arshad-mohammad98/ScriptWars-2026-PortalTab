# PortalTab

Two-window physics playground where a ball travels seamlessly across separate browser windows placed side by side or stacked vertically using pure Vanilla HTML, CSS, and JavaScript.

Script Wars 2026  
GeekHaven × OpenCode, IIIT Allahabad  
Task 03 — PortalTab (2-Window Edition)

## Live Demo

<!-- Add your verified Vercel deployment URL here before final submission -->

## Quick Start for Judges

1. Open the app in a **desktop browser** (Chrome, Edge, or Firefox).
2. Ensure both windows use the **same browser profile**, **same origin**, **same display**, and **100% zoom**.
3. Click **Open Second Window** in the top header (allow popups if prompted, or open the same URL manually in a second window).
4. Place both windows **side by side** so their edges meet. On Windows, press `Win + Left` on one window and `Win + Right` on the other to snap them cleanly.
5. Drag and flick the coral ball toward the illuminated blue (`#2563EB`) or purple (`#7C3AED`) portal edge.
6. Watch the ball cross smoothly into the second window with preserved trajectory, speed, and desktop vertical alignment.
7. Optionally stack the windows **vertically** (`Win + Up` / `Win + Down` or drag edge-to-edge) to activate top/bottom portals.
8. Press **Reset Ball** (`R`) in either window at any time to spawn or recover the ball cleanly into that window.

## Features

- **Manual delta-time physics engine**: Substepped integration (`requestAnimationFrame` + clamped `dt`) without gravity, friction, or external physics engines.
- **Click-and-flick launching**: Pointer Events (`setPointerCapture`) supporting mouse, touch, and pen with directional launch preview and stationary-release detection.
- **Elastic wall & corner collisions**: Radius-aware boundary reflection preserving velocity magnitude.
- **BroadcastChannel discovery**: Automatic peer detection on `'portaltab-sync'` with per-instance `crypto.randomUUID()` session IDs and third-window standby isolation.
- **Single-ball ownership**: Authoritative `ballMode` state machine (`owned`, `transferring`, `remote`, `standby`) with monotonic `ownershipVersion`.
- **Horizontal portal transfer**: Seamless left-to-right and right-to-left crossing strictly across the overlapping vertical region.
- **Optional vertical portal transfer**: Top-to-bottom and bottom-to-top transfer preserving horizontal desktop alignment when windows are stacked.
- **Desktop position & velocity preservation**: Maps local canvas CSS coordinates into desktop space using measured chrome offsets and `getBoundingClientRect()`.
- **Peer heartbeat monitoring**: Sends heartbeats every `450ms` and reverts portals to solid walls within `1.6s` on silent disconnect (or immediately via `GOODBYE` on `beforeunload`/`pagehide`).
- **Synchronized transfer counter**: Counts validated transfers identically across both connected windows without incrementing on retries or duplicates.
- **Synchronized controls**: Play/Pause (`Space`) syncs across both windows; Reset (`R`) spawns cleanly without duplicating the ball.
- **Bounded motion trails**: Pre-allocated 18-point circular buffer toggled with `T`.

## Screenshots

- **Single-window playground** (`screenshots/playground.png`)

  ![Single-window PortalTab playground](screenshots/playground.png)

- **Connected side-by-side visible desktop windows** (`screenshots/connected.png`)

  ![Two connected side-by-side Chrome windows](screenshots/connected.png)

- **Live horizontal transfer near the receiving portal edge** (`screenshots/transfer.png`)

  ![Ball arriving at the right window left portal edge with transfer count updated](screenshots/transfer.png)

- **Optional vertical stacked portal arrangement** (`screenshots/vertical.png`)

  ![Two connected vertically stacked Chrome windows](screenshots/vertical.png)

- **Responsive mobile layout (`390×844`)** (`screenshots/mobile.png`)

  ![Mobile responsive view of PortalTab](screenshots/mobile.png)

## Running Locally

Clone the repository and serve the root directory over a static HTTP server (no build step, framework, or backend required):

```bash
git clone https://github.com/arshad-mohammad98/ScriptWars-2026-PortalTab.git
cd ScriptWars-2026-PortalTab
npx serve -l 3000 .
```

Open `http://localhost:3000` in both browser windows. Both windows **must** share the exact same scheme, hostname, and port (`http://localhost:3000`) because `BroadcastChannel` is origin-scoped. Do not open `index.html` directly via `file://`, as browsers isolate or block cross-window `BroadcastChannel` messaging on opaque file origins.

## How It Works

- **Physics integration**: `stepBallPhysics` in `physics.js` clamps frame delta time (`MAX_FRAME_DT = 0.05s`) and splits movement into distance-bounded substeps (`max(4, radius * 0.4)` px) so fast launches cannot skip boundaries or portals.
- **Collision detection**: Boundaries outside an active portal span reflect penetration overshoot and flip only the incoming velocity component, keeping `hypot(vx, vy)` invariant across horizontal, vertical, and corner bounces.
- **Flick velocity**: `computeFlickVelocity` evaluates pointer samples inside a `110ms` window, returns `(0, 0)` after a `>100ms` stationary pause or tiny `<4px` tremor, floors `effectiveDt` at `12ms`, and caps speed at `1600 px/s`.
- **Peer discovery**: Windows announce `HELLO` on load with two short retries; the first respondent replies `WELCOME` and pairs while third+ windows receive `PAIR_BUSY` and enter non-interfering `standby`.
- **Window geometry**: `measureWindowGeometry` polls `screenX`, `screenY`, `outerWidth`, `outerHeight`, `innerWidth`, `innerHeight`, `devicePixelRatio`, and `canvas.getBoundingClientRect()` to track desktop coordinates whenever windows move or resize.
- **Coordinate transformation**: `canvasToDesktop` and `desktopToCanvas` translate between local canvas CSS pixels and shared desktop CSS coordinates so uneven toolbars or vertical window offsets line up continuously.
- **Ownership transfer**: Crossing a valid portal sets `ballMode = 'transferring'`, halts local simulation, emits a versioned `BALL_HANDOFF` with a UUID `transferId`, and commits `ballMode = 'remote'` upon receiving `HANDOFF_ACK`.
- **Acknowledgements & retries**: Unacknowledged handoffs retry the identical `transferId` every `120ms` (up to 5 attempts) while the receiver deduplicates via `processedTransfers` and `ownershipVersion`.
- **Heartbeat monitoring**: `HEARTBEAT` frames (`450ms`) keep connection status, pause state, and `ownershipVersion` reconciled; missing heartbeats for `1600ms` or receiving `GOODBYE` tears down the portal and restores solid walls.

## Official Evaluation Questions

### Question 1

> *What exact values are you sending over BroadcastChannel when the ball crosses over? If Window B is placed slightly lower than Window A on my screen, show me where you adjust the ball's y position so it lines up.*

When the ball crosses an aligned portal edge, `initiateHandoff()` in `script.js` sends the following `BALL_HANDOFF` object over `'portaltab-sync'`:

```js
const desktopPos = P.canvasToDesktop(state.geom, crossing.x, crossing.y);
const message = {
  type: 'BALL_HANDOFF',
  senderId: windowId,
  targetId: state.peer.id,
  transferId,
  ownershipVersion: nextVersion,
  direction: crossing.direction,
  desktopX: desktopPos.x,
  desktopY: desktopPos.y,
  overshoot: crossing.overshoot,
  vx: state.ball.vx,
  vy: state.ball.vy,
  radius: state.ball.radius,
  paused: state.isPaused
};
```

In `physics.js`, `measureWindowGeometry(canvas)` computes each canvas's desktop origin by estimating window chrome offsets (`chromeLeft`, `chromeTop`) and adding `canvas.getBoundingClientRect()`:

```js
function measureWindowGeometry(canvas) {
  const rect = canvas.getBoundingClientRect();
  const chromeX = Math.max(0, window.outerWidth - window.innerWidth);
  const chromeLeft = chromeX * 0.5;
  const chromeY = Math.max(0, window.outerHeight - window.innerHeight);
  const chromeTop = Math.max(0, chromeY - Math.min(chromeLeft, chromeY));

  return {
    ...,
    canvasX: window.screenX + chromeLeft + rect.left,
    canvasY: window.screenY + chromeTop + rect.top
  };
}

function canvasToDesktop(geom, x, y) {
  return { x: geom.canvasX + x, y: geom.canvasY + y };
}

function desktopToCanvas(geom, desktopX, desktopY) {
  return { x: desktopX - geom.canvasX, y: desktopY - geom.canvasY };
}
```

In `handleBallHandoff(msg)` inside `script.js`, the receiving window adjusts the coordinate into its own local canvas space using `P.desktopToCanvas(state.geom, msg.desktopX, msg.desktopY)`:

```js
const mapped = P.desktopToCanvas(state.geom, msg.desktopX, msg.desktopY);
const perpCoord = isHoriz ? mapped.y : mapped.x;
const clampedPerp = Math.min(perpMax - r, Math.max(r, perpCoord));
```

**Numerical example:**
- Source Canvas desktop top (`srcGeom.canvasY`) = `110px`
- Destination Canvas desktop top (`dstGeom.canvasY`) = `126px`
- Source ball Y = `400px`
- `canvasToDesktop` computes global Y: `110 + 400 = 510px` (`msg.desktopY = 510`)
- `desktopToCanvas` computes destination local Y: `510 - 126 = 384px`

Directly copying `400px` without subtracting the `16px` difference in canvas top offsets would spawn the ball `16px` too low on the physical monitor (`526px` instead of `510px`), breaking visual continuity across the shared edge.

For **vertical transfer** (`top` ↔ `bottom`), the exact same functions preserve horizontal alignment on the X axis: `canvasToDesktop` sends `desktopX = srcGeom.canvasX + crossing.x`, and `desktopToCanvas` computes `mapped.x = msg.desktopX - dstGeom.canvasX`.

### Question 2

> *Walk me through the exact frame where the ball hits the portal edge. How do you stop the first window from sending multiple handoff messages and spawning duplicate balls?*

1. **Boundary crossing & portal eligibility**: In `tick(nowMs)`, physics runs only while `state.ballMode === 'owned'`. Inside `stepBallPhysics()` (`physics.js`), each substep checks whether the ball is moving outward across the active `portal.side` and its perpendicular center is inside the valid shared span (`inPortalSpan`: `[portal.start + r, portal.end - r]`). The moment `ball.x >= width` (right portal), `ball.x <= 0` (left), `ball.y >= height` (bottom), or `ball.y <= 0` (top), `stepBallPhysics()` returns `{ direction, x, y, overshoot }` immediately and stops integrating.
2. **Transferring state & immediate suspension**: `tick()` calls `initiateHandoff(crossing, nowMs)` (`script.js`), which **synchronously** switches `state.ballMode = 'transferring'`, cancels any drag, clears the trail, generates a unique `transferId = generateId()`, and increments `nextVersion = state.ownershipVersion + 1` **before** calling `postMessageSafe(message)`. On every subsequent animation frame while `ballMode !== 'owned'`, physics integration is skipped so Window A cannot emit a second `BALL_HANDOFF` for that crossing.
3. **Target validation & duplicate rejection**: In Window B, `handleBallHandoff(msg)` verifies `msg.senderId === state.peer.id && msg.targetId === windowId`, validates numeric bounds, checks `msg.ownershipVersion > state.ownershipVersion`, and checks `state.processedTransfers.get(msg.transferId)`:

```js
const existing = state.processedTransfers.get(msg.transferId);
if (existing) {
  if (existing.accepted) {
    postMessageSafe({
      type: 'HANDOFF_ACK',
      senderId: windowId,
      targetId: msg.senderId,
      transferId: msg.transferId,
      ownershipVersion: existing.ownershipVersion,
      transferCount: existing.transferCount
    });
  } else {
    sendReject(msg.senderId, msg.transferId, 'already-rejected');
  }
  return;
}
```

4. **Acknowledgement, safe retries & reconciliation**: Once accepted, Window B records `{ accepted: true, ownershipVersion, transferCount }` in `processedTransfers`, becomes `ballMode = 'owned'`, and replies with `HANDOFF_ACK`. Window A's `handleHandoffAck(msg)` verifies that `senderId`, `targetId`, `transferId`, and `ownershipVersion` match `state.pendingHandoff` before switching to `ballMode = 'remote'`. If an ACK is dropped, `runPeriodicMaintenance()` retries the **same `transferId` and `ownershipVersion`** (`pending.message`) up to 5 times every `120ms`; Window B recognizes the seen `transferId` and resends `HANDOFF_ACK` without re-spawning the ball or re-incrementing `transferCount` (distinguishing an idempotent retry from a new handoff). `HEARTBEAT` frames also carry `ownerId` and `ownershipVersion` so both windows reconcile safely even if all ACKs were delayed.

## Keyboard Shortcuts

- `Space` — Play / Pause simulation (synced across connected windows; ignored when a button or text input has focus)
- `R` — Reset / Spawn ball in the current window
- `T` — Toggle motion trail on or off
- `Escape` — Close the Help dialog or cancel an active ball drag

## Performance Verification

Measured locally on Windows (`1920×1032` working area) in isolated Chrome sessions (both visible desktop windows and `--headless=new` integration runs):

- **41 / 41** automated Phase 2/3 integration checks passed after the final code edit (`100` consecutive live horizontal transfers completed in `64.2s` with `0` duplicate balls and `0` lost balls).
- **121.4 s** extended foreground endurance run completed **167** live cross-window transfers across **239** sampled intervals with `0` duplicate-ownership incidents, `0` lost-ball incidents, and synchronized counters.
- **Coordinate alignment error**: `0.00 px` (`+100px` vertical offset), `0.22 px` (`+16px` vertical offset), `0.17 px` (`+40px` vertical-mode horizontal offset).
- **Velocity difference across handoff**: `0 px/s` preserved speed.
- **Handoff ACK latency**: `0.1 ms` measured locally on `BroadcastChannel`.
- **Peer disconnect detection**: `13–14 ms` via `beforeunload`/`pagehide` `GOODBYE`; `1507 ms` via silent heartbeat timeout (`< 2000 ms` target).
- **Responsive layout & errors**: `9 / 9` tested viewports (`360×800` to `1920×1080`) passed with **0** console, runtime, or resource errors.

These measurements reflect local Chromium runs on a single desktop machine; timing and framerate on other browsers, hardware, or operating systems may vary.

## Limitations

- **Estimated browser chrome offsets**: Browsers do not expose exact OS frame thicknesses independently from inner toolbars; `measureWindowGeometry` estimates symmetric left/right and thin bottom borders from `outerWidth - innerWidth` and `outerHeight - innerHeight`.
- **Docked developer tools**: Opening docked DevTools inside one window shifts `outerWidth - innerWidth` or `outerHeight - innerHeight`, which alters that window's estimated chrome offset.
- **Display scaling & multi-monitor differences**: Different OS DPI scaling factors across monitors or per-window browser zoom can introduce coordinate offsets.
- **Background tab timer throttling**: Minimized or heavily throttled background tabs may delay `HEARTBEAT` messages beyond 2 seconds when neither window stays active in the foreground.
- **Popup blockers**: Clicking **Open Second Window** may require permitting popups for the origin; a manual Copy URL fallback is provided if blocked.
- **Desktop focus & pair limit**: Side-by-side multi-window dragging is intended for desktop browsers; active sessions are capped at two connected windows (additional windows enter standby).

## Author

Mohammad Arshad  
Galgotias University  

Built for **Script Wars 2026** (GeekHaven × OpenCode, IIIT Allahabad) — Task 03: PortalTab (2-Window Edition).
