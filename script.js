(() => {
  'use strict';

  const P = window.PortalPhysics;
  const CHANNEL_NAME = 'portaltab-sync';
  const MAINTENANCE_MS = 100;
  const HEARTBEAT_MS = 450;
  const PEER_TIMEOUT_MS = 1600;
  const HANDOFF_RETRY_MS = 120;
  const MAX_HANDOFF_ATTEMPTS = 5;
  const TRAIL_CAPACITY = 18;
  const PULSE_DURATION_MS = 320;
  const MAX_PROCESSED_TRANSFERS = 32;

  const canvas = document.getElementById('sim-canvas');
  const ctx = canvas.getContext('2d');
  const stageFrame = canvas.parentElement;
  const motionQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

  const ui = {
    connectionPill: document.getElementById('connection-pill'),
    connectionText: document.getElementById('connection-text'),
    openWindowBtn: document.getElementById('open-window-btn'),
    helpBtn: document.getElementById('help-btn'),
    helpDialog: document.getElementById('help-dialog'),
    closeHelpBtn: document.getElementById('close-help-btn'),
    diagBody: document.getElementById('diag-body'),
    noticeBanner: document.getElementById('notice-banner'),
    noticeText: document.getElementById('notice-text'),
    copyUrlBtn: document.getElementById('copy-url-btn'),
    dismissNoticeBtn: document.getElementById('dismiss-notice-btn'),
    stageHint: document.getElementById('stage-hint'),
    playPauseBtn: document.getElementById('play-pause-btn'),
    resetBtn: document.getElementById('reset-btn'),
    trailBtn: document.getElementById('trail-btn'),
    metricRole: document.getElementById('metric-role'),
    metricPos: document.getElementById('metric-pos'),
    metricSpeed: document.getElementById('metric-speed'),
    metricTransfers: document.getElementById('metric-transfers')
  };

  function generateId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function shortLabel(id) {
    return id ? id.slice(0, 4).toUpperCase() : '----';
  }

  const windowId = generateId();
  const createdAt = Date.now();
  const channelSupported = typeof BroadcastChannel === 'function';

  const state = {
    width: 0,
    height: 0,
    dpr: window.devicePixelRatio || 1,
    hasSized: false,
    ball: P.createBall(640, 420),
    ballMode: 'owned', // 'owned' | 'transferring' | 'remote' | 'standby'
    ownershipVersion: 0,
    transferCount: 0,
    isPaused: false,
    pauseStamp: { at: 0, id: '' },
    trailEnabled: true,
    trail: Array.from({ length: TRAIL_CAPACITY }, () => ({ x: 0, y: 0 })),
    trailHead: 0,
    trailCount: 0,
    trailAccum: 0,
    drag: {
      active: false,
      pointerId: null,
      offsetX: 0,
      offsetY: 0,
      samples: [],
      previewVx: 0,
      previewVy: 0
    },
    geom: null,
    geomSeq: 0,
    peer: null,
    alignment: null,
    pendingHandoff: null,
    processedTransfers: new Map(),
    pairBusySince: 0,
    observedPeers: new Map(),
    busyReplyTimestamps: new Map(),
    lastResetStamp: { at: 0, id: '' },
    portalPulse: null,
    lastFrameMs: performance.now(),
    lastHeartbeatSentMs: 0,
    rafId: null,
    maintenanceId: null,
    helloRetryIds: [],
    resizeObserver: null,
    channel: null,
    dotPattern: null,
    lastPosText: '',
    lastSpeedText: '',
    lastTransfersText: '',
    tornDown: false
  };

  function buildDotPattern() {
    const tile = document.createElement('canvas');
    tile.width = 24;
    tile.height = 24;
    const tctx = tile.getContext('2d');
    tctx.fillStyle = '#D5DAE1';
    tctx.beginPath();
    tctx.arc(12, 12, 1, 0, Math.PI * 2);
    tctx.fill();
    state.dotPattern = ctx.createPattern(tile, 'repeat');
  }

  function clearTrail() {
    state.trailHead = 0;
    state.trailCount = 0;
    state.trailAccum = 0;
  }

  function pushTrailPoint(x, y) {
    state.trail[state.trailHead].x = x;
    state.trail[state.trailHead].y = y;
    state.trailHead = (state.trailHead + 1) % TRAIL_CAPACITY;
    if (state.trailCount < TRAIL_CAPACITY) {
      state.trailCount++;
    }
  }

  function recordProcessedTransfer(transferId, result) {
    state.processedTransfers.set(transferId, result);
    if (state.processedTransfers.size > MAX_PROCESSED_TRANSFERS) {
      const oldestKey = state.processedTransfers.keys().next().value;
      state.processedTransfers.delete(oldestKey);
    }
  }

  function showNotice(text, allowCopy) {
    ui.noticeText.textContent = text;
    ui.copyUrlBtn.hidden = !allowCopy;
    ui.noticeBanner.hidden = false;
  }

  function hideNotice() {
    ui.noticeBanner.hidden = true;
  }

  function postMessageSafe(payload) {
    if (!state.channel || state.tornDown) return;
    try {
      state.channel.postMessage(payload);
    } catch {
      // Ignore closed channel errors during teardown
    }
  }

  function geometriesEqual(a, b) {
    if (!a || !b) return false;
    return (
      Math.abs(a.screenX - b.screenX) < 0.1 &&
      Math.abs(a.screenY - b.screenY) < 0.1 &&
      a.innerWidth === b.innerWidth &&
      a.innerHeight === b.innerHeight &&
      a.outerWidth === b.outerWidth &&
      a.outerHeight === b.outerHeight &&
      Math.abs(a.canvasLeft - b.canvasLeft) < 0.1 &&
      Math.abs(a.canvasTop - b.canvasTop) < 0.1 &&
      Math.abs(a.canvasWidth - b.canvasWidth) < 0.1 &&
      Math.abs(a.canvasHeight - b.canvasHeight) < 0.1 &&
      a.dpr === b.dpr
    );
  }

  function recomputeAlignment() {
    if (!state.peer || !state.peer.geometry || !state.geom) {
      state.alignment = null;
      return;
    }
    const prevOrient = state.alignment ? state.alignment.orientation : null;
    const prevAligned = state.alignment ? state.alignment.aligned : false;
    state.alignment = P.analyzePeerAlignment(
      state.geom,
      state.peer.geometry,
      windowId,
      state.peer.id,
      prevOrient
    );
    if (prevAligned && !state.alignment.aligned && state.ballMode === 'owned') {
      P.clampBallToBounds(state.ball, state.width, state.height);
    }
  }

  function refreshGeometry(broadcastIfChanged) {
    const nextGeom = P.measureWindowGeometry(canvas);
    const changed = !geometriesEqual(state.geom, nextGeom);
    if (changed) {
      state.geom = nextGeom;
      state.geomSeq++;
    }

    if (nextGeom.dpr !== state.dpr) {
      syncCanvasSize(stageFrame.clientWidth, stageFrame.clientHeight);
    }

    if (changed) {
      recomputeAlignment();
      updateStatusUI();
      if (broadcastIfChanged && state.peer) {
        postMessageSafe({
          type: 'GEOMETRY',
          senderId: windowId,
          geomSeq: state.geomSeq,
          geometry: state.geom
        });
      }
    }
  }

  function compareIdentity(atA, idA, atB, idB) {
    if (atA !== atB) return atA - atB;
    return idA < idB ? -1 : idA > idB ? 1 : 0;
  }

  function resolveInitialOwnership(peerOwned, peerCreatedAt, peerId) {
    const localOwned = state.ballMode === 'owned';
    if (localOwned !== peerOwned) {
      return;
    }
    const iWin = compareIdentity(createdAt, windowId, peerCreatedAt, peerId) < 0;
    if (iWin) {
      state.ballMode = 'owned';
    } else {
      cancelDrag();
      clearTrail();
      state.ballMode = 'remote';
    }
  }

  function cancelDrag() {
    if (!state.drag.active) return;
    if (state.drag.pointerId !== null) {
      try {
        if (canvas.hasPointerCapture(state.drag.pointerId)) {
          canvas.releasePointerCapture(state.drag.pointerId);
        }
      } catch {
        // Ignore if capture already released
      }
    }
    state.drag.active = false;
    state.drag.pointerId = null;
    state.drag.samples = [];
    state.drag.previewVx = 0;
    state.drag.previewVy = 0;
    canvas.style.cursor = 'default';
  }

  function clearHelloRetries() {
    for (const id of state.helloRetryIds) {
      clearTimeout(id);
    }
    state.helloRetryIds = [];
  }

  function pairWithPeer(msg) {
    const isNewPeer = !state.peer || state.peer.id !== msg.senderId;
    if (state.ballMode === 'standby') {
      state.ballMode = 'remote';
    }
    clearHelloRetries();
    refreshGeometry(false);

    if (isNewPeer) {
      state.pendingHandoff = null;
      state.processedTransfers.clear();
      state.ownershipVersion = Math.max(1, msg.ownershipVersion || 0, state.ownershipVersion);
      state.transferCount = Math.max(0, msg.transferCount || 0);
    }

    state.peer = {
      id: msg.senderId,
      createdAt: msg.createdAt,
      ownerId: msg.ownerId || null,
      geometry: msg.geometry,
      geomSeq: msg.geomSeq || 0,
      lastSeenLocalMs: performance.now()
    };

    if (isNewPeer) {
      const peerOwned = msg.ownerId ? msg.ownerId === msg.senderId : Boolean(msg.ownsBall);
      resolveInitialOwnership(peerOwned, msg.createdAt, msg.senderId);
      if (state.ballMode === 'remote' && typeof msg.paused === 'boolean') {
        state.isPaused = msg.paused;
      }
    }
    recomputeAlignment();
    updateStatusUI();
  }

  function handlePeerLost(reason) {
    if (!state.peer) return;
    if (state.ballMode === 'transferring' && state.pendingHandoff) {
      state.ball = { ...state.pendingHandoff.ballSnapshot };
      P.clampBallToBounds(state.ball, state.width, state.height);
      state.ballMode = 'owned';
    }
    state.pendingHandoff = null;
    state.peer = null;
    state.alignment = null;
    if (state.ballMode === 'owned') {
      P.clampBallToBounds(state.ball, state.width, state.height);
    }
    updateStatusUI(reason);
  }

  function buildSyncPayload(type, extra) {
    return {
      type,
      senderId: windowId,
      createdAt,
      ownsBall: state.ballMode === 'owned',
      ownerId: state.ballMode === 'owned' ? windowId : state.peer ? state.peer.id : null,
      ownershipVersion: state.ownershipVersion,
      transferCount: state.transferCount,
      paused: state.isPaused,
      geomSeq: state.geomSeq,
      geometry: state.geom,
      ...extra
    };
  }

  function announceHello() {
    if (!channelSupported || state.tornDown || state.ballMode === 'standby') return;
    refreshGeometry(false);
    postMessageSafe(buildSyncPayload('HELLO'));
  }

  function expectedEntrySideFor(direction) {
    if (direction === 'right') return 'left';
    if (direction === 'left') return 'right';
    if (direction === 'bottom') return 'top';
    if (direction === 'top') return 'bottom';
    return null;
  }

  function sendReject(targetId, transferId, reason) {
    postMessageSafe({
      type: 'HANDOFF_REJECT',
      senderId: windowId,
      targetId,
      transferId,
      ownershipVersion: state.ownershipVersion,
      ownerId: state.ballMode === 'owned' ? windowId : null,
      reason
    });
  }

  function handleBallHandoff(msg) {
    if (!state.peer || msg.senderId !== state.peer.id || msg.targetId !== windowId) return;
    state.peer.lastSeenLocalMs = performance.now();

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

    const numsValid =
      Number.isFinite(msg.desktopX) &&
      Number.isFinite(msg.desktopY) &&
      Number.isFinite(msg.vx) &&
      Number.isFinite(msg.vy) &&
      Number.isFinite(msg.radius) &&
      msg.radius > 0 &&
      Number.isFinite(msg.ownershipVersion);

    if (!numsValid || msg.ownershipVersion <= state.ownershipVersion) {
      recordProcessedTransfer(msg.transferId, { accepted: false });
      sendReject(msg.senderId, msg.transferId, 'invalid-or-stale');
      return;
    }

    refreshGeometry(false);
    const entrySide = expectedEntrySideFor(msg.direction);
    if (!entrySide || !state.alignment || !state.alignment.aligned || state.alignment.portalSide !== entrySide) {
      recordProcessedTransfer(msg.transferId, { accepted: false });
      sendReject(msg.senderId, msg.transferId, 'portal-misaligned');
      return;
    }

    const mapped = P.desktopToCanvas(state.geom, msg.desktopX, msg.desktopY);
    const r = msg.radius;
    const overshoot = Number.isFinite(msg.overshoot) ? Math.max(0, msg.overshoot) : 0;
    const isHoriz = entrySide === 'left' || entrySide === 'right';
    const perpCoord = isHoriz ? mapped.y : mapped.x;
    const perpMax = isHoriz ? state.height : state.width;

    if (perpCoord < r - 2 || perpCoord > perpMax - r + 2) {
      recordProcessedTransfer(msg.transferId, { accepted: false });
      sendReject(msg.senderId, msg.transferId, isHoriz ? 'outside-vertical-bounds' : 'outside-horizontal-bounds');
      return;
    }

    const clampedPerp = Math.min(perpMax - r, Math.max(r, perpCoord));
    const crossMax = isHoriz ? state.width : state.height;
    const crossCoord =
      entrySide === 'left' || entrySide === 'top'
        ? Math.min(crossMax - r, overshoot)
        : Math.max(r, crossMax - overshoot);
    const destX = isHoriz ? crossCoord : clampedPerp;
    const destY = isHoriz ? clampedPerp : crossCoord;

    cancelDrag();
    clearTrail();
    state.pendingHandoff = null;
    state.ballMode = 'owned';
    state.ownershipVersion = msg.ownershipVersion;
    state.transferCount += 1;
    state.isPaused = Boolean(msg.paused);
    state.ball = {
      x: destX,
      y: destY,
      vx: msg.vx,
      vy: msg.vy,
      radius: r
    };
    if (state.trailEnabled) {
      pushTrailPoint(destX, destY);
    }
    state.portalPulse = {
      side: entrySide,
      pos: isHoriz ? destY : destX,
      startMs: performance.now()
    };
    state.lastFrameMs = performance.now();

    const ackRecord = {
      accepted: true,
      ownershipVersion: state.ownershipVersion,
      transferCount: state.transferCount
    };
    recordProcessedTransfer(msg.transferId, ackRecord);

    postMessageSafe({
      type: 'HANDOFF_ACK',
      senderId: windowId,
      targetId: msg.senderId,
      transferId: msg.transferId,
      ownershipVersion: state.ownershipVersion,
      transferCount: state.transferCount
    });
    updateStatusUI();
  }

  function handleHandoffAck(msg) {
    if (!state.pendingHandoff || !state.peer) return;
    if (msg.senderId !== state.peer.id || msg.targetId !== windowId) return;
    if (
      msg.transferId !== state.pendingHandoff.transferId ||
      msg.ownershipVersion !== state.pendingHandoff.ownershipVersion
    ) {
      return;
    }

    state.peer.lastSeenLocalMs = performance.now();
    state.ownershipVersion = msg.ownershipVersion;
    state.transferCount = msg.transferCount;
    state.pendingHandoff = null;
    state.ballMode = 'remote';
    updateStatusUI();
  }

  function handleHandoffReject(msg) {
    if (!state.pendingHandoff || !state.peer) return;
    if (msg.senderId !== state.peer.id || msg.targetId !== windowId) return;
    if (msg.transferId !== state.pendingHandoff.transferId) return;

    state.peer.lastSeenLocalMs = performance.now();
    const pendingVersion = state.pendingHandoff.ownershipVersion;
    const snap = state.pendingHandoff.ballSnapshot;
    const dir = state.pendingHandoff.message.direction;
    state.ownershipVersion = Math.max(state.ownershipVersion, pendingVersion, msg.ownershipVersion || 0);
    state.pendingHandoff = null;

    if (msg.ownerId === state.peer.id) {
      state.ballMode = 'remote';
      updateStatusUI();
      return;
    }

    state.ball = { ...snap };
    if ((dir === 'left' && state.ball.vx < 0) || (dir === 'right' && state.ball.vx > 0)) {
      state.ball.vx = -state.ball.vx;
    }
    if ((dir === 'top' && state.ball.vy < 0) || (dir === 'bottom' && state.ball.vy > 0)) {
      state.ball.vy = -state.ball.vy;
    }
    P.clampBallToBounds(state.ball, state.width, state.height);
    state.ballMode = 'owned';
    state.lastFrameMs = performance.now();
    updateStatusUI();
  }

  function handleChannelMessage(event) {
    const msg = event.data;
    if (!msg || typeof msg.type !== 'string' || !msg.senderId) return;
    if (msg.senderId === windowId) return;

    const now = performance.now();

    if (state.ballMode === 'standby' && msg.type !== 'PAIR_BUSY' && msg.type !== 'GOODBYE') {
      state.observedPeers.set(msg.senderId, now);
    }

    switch (msg.type) {
      case 'HELLO': {
        if (state.peer && state.peer.id !== msg.senderId) {
          const lastReply = state.busyReplyTimestamps.get(msg.senderId) || 0;
          if (now - lastReply > 400) {
            state.busyReplyTimestamps.set(msg.senderId, now);
            postMessageSafe({ type: 'PAIR_BUSY', senderId: windowId, targetId: msg.senderId });
          }
          return;
        }
        const wasSame = Boolean(state.peer && state.peer.id === msg.senderId);
        pairWithPeer(msg);
        if (!wasSame) {
          postMessageSafe(buildSyncPayload('WELCOME', { targetId: msg.senderId }));
        }
        break;
      }

      case 'WELCOME': {
        if (msg.targetId !== windowId) return;
        if (state.peer && state.peer.id !== msg.senderId) return;
        pairWithPeer(msg);
        break;
      }

      case 'HEARTBEAT': {
        if (!state.peer || state.peer.id !== msg.senderId) return;
        state.peer.lastSeenLocalMs = now;
        if (typeof msg.geomSeq === 'number' && msg.geomSeq !== state.peer.geomSeq) {
          postMessageSafe({ type: 'REQUEST_GEOMETRY', senderId: windowId, targetId: msg.senderId });
        }
        if (typeof msg.ownershipVersion === 'number' && msg.ownershipVersion > state.ownershipVersion) {
          state.ownershipVersion = msg.ownershipVersion;
          if (typeof msg.transferCount === 'number') {
            state.transferCount = msg.transferCount;
          }
          if (state.ballMode === 'transferring' && msg.ownerId === msg.senderId) {
            state.pendingHandoff = null;
            state.ballMode = 'remote';
          }
          updateStatusUI();
        } else if (state.ballMode === 'owned' && msg.ownerId === msg.senderId && msg.ownershipVersion === state.ownershipVersion) {
          resolveInitialOwnership(true, msg.createdAt, msg.senderId);
          updateStatusUI();
        }
        break;
      }

      case 'REQUEST_GEOMETRY': {
        if (!state.peer || state.peer.id !== msg.senderId || msg.targetId !== windowId) return;
        refreshGeometry(false);
        postMessageSafe({
          type: 'GEOMETRY',
          senderId: windowId,
          geomSeq: state.geomSeq,
          geometry: state.geom
        });
        break;
      }

      case 'GEOMETRY': {
        if (!state.peer || state.peer.id !== msg.senderId || !msg.geometry) return;
        state.peer.lastSeenLocalMs = now;
        state.peer.geometry = msg.geometry;
        if (typeof msg.geomSeq === 'number') {
          state.peer.geomSeq = msg.geomSeq;
        }
        recomputeAlignment();
        updateStatusUI();
        break;
      }

      case 'BALL_HANDOFF': {
        handleBallHandoff(msg);
        break;
      }

      case 'HANDOFF_ACK': {
        handleHandoffAck(msg);
        break;
      }

      case 'HANDOFF_REJECT': {
        handleHandoffReject(msg);
        break;
      }

      case 'PAUSE_SYNC': {
        if (!state.peer || state.peer.id !== msg.senderId) return;
        state.peer.lastSeenLocalMs = now;
        const incomingNewer = compareIdentity(state.pauseStamp.at, state.pauseStamp.id, msg.at, msg.senderId) < 0;
        if (incomingNewer) {
          state.pauseStamp = { at: msg.at, id: msg.senderId };
          state.isPaused = Boolean(msg.paused);
          state.lastFrameMs = now;
          updateStatusUI();
        }
        break;
      }

      case 'RESET_CLAIM': {
        if (!state.peer || state.peer.id !== msg.senderId) return;
        state.peer.lastSeenLocalMs = now;
        const incomingWins =
          msg.ownershipVersion > state.ownershipVersion ||
          (msg.ownershipVersion === state.ownershipVersion &&
            compareIdentity(state.lastResetStamp.at, state.lastResetStamp.id, msg.resetAt, msg.senderId) < 0);
        if (incomingWins) {
          state.lastResetStamp = { at: msg.resetAt, id: msg.senderId };
          state.ownershipVersion = msg.ownershipVersion;
          state.pendingHandoff = null;
          cancelDrag();
          clearTrail();
          state.ballMode = 'remote';
          updateStatusUI();
        }
        break;
      }

      case 'PAIR_BUSY': {
        if (msg.targetId !== windowId || state.peer) return;
        clearHelloRetries();
        cancelDrag();
        clearTrail();
        state.pendingHandoff = null;
        state.ballMode = 'standby';
        state.pairBusySince = now;
        state.observedPeers.set(msg.senderId, now);
        updateStatusUI();
        break;
      }

      case 'GOODBYE': {
        if (state.peer && state.peer.id === msg.senderId) {
          handlePeerLost('closed');
        } else if (state.ballMode === 'standby') {
          state.observedPeers.delete(msg.senderId);
          if (state.observedPeers.size < 2) {
            state.ballMode = 'owned';
            scheduleDiscovery();
            updateStatusUI();
          }
        }
        break;
      }
    }
  }

  function scheduleDiscovery() {
    clearHelloRetries();
    announceHello();
    state.helloRetryIds.push(
      setTimeout(() => {
        if (!state.peer && state.ballMode !== 'standby' && !state.tornDown) announceHello();
      }, 250),
      setTimeout(() => {
        if (!state.peer && state.ballMode !== 'standby' && !state.tornDown) announceHello();
      }, 650)
    );
  }

  function initChannel() {
    if (!channelSupported) {
      updateStatusUI();
      showNotice('BroadcastChannel is unavailable in this browser context. Single-window mode remains active.', false);
      return;
    }
    state.channel = new BroadcastChannel(CHANNEL_NAME);
    state.channel.addEventListener('message', handleChannelMessage);
    scheduleDiscovery();
  }

  function runPeriodicMaintenance() {
    if (state.tornDown) return;
    const now = performance.now();

    refreshGeometry(true);

    if (state.ballMode === 'transferring' && state.pendingHandoff && state.peer) {
      const pending = state.pendingHandoff;
      if (now - pending.lastAttemptMs >= HANDOFF_RETRY_MS && pending.attempts < MAX_HANDOFF_ATTEMPTS) {
        pending.lastAttemptMs = now;
        pending.attempts += 1;
        postMessageSafe(pending.message);
      }
    }

    if (channelSupported && state.ballMode !== 'standby' && now - state.lastHeartbeatSentMs >= HEARTBEAT_MS) {
      state.lastHeartbeatSentMs = now;
      if (state.peer) {
        postMessageSafe({
          type: 'HEARTBEAT',
          senderId: windowId,
          createdAt,
          ownerId: state.ballMode === 'owned' ? windowId : state.ballMode === 'remote' ? state.peer.id : null,
          ownershipVersion: state.ownershipVersion,
          transferCount: state.transferCount,
          paused: state.isPaused,
          geomSeq: state.geomSeq
        });
      }
    }

    if (state.peer && now - state.peer.lastSeenLocalMs > PEER_TIMEOUT_MS) {
      handlePeerLost('timeout');
    }

    if (state.ballMode === 'standby') {
      for (const [id, seenAt] of state.observedPeers) {
        if (now - seenAt > PEER_TIMEOUT_MS) {
          state.observedPeers.delete(id);
        }
      }
      if (state.observedPeers.size < 2 && now - state.pairBusySince > PEER_TIMEOUT_MS) {
        state.ballMode = 'owned';
        scheduleDiscovery();
        updateStatusUI();
      }
    }
  }

  function syncCanvasSize(rawWidth, rawHeight) {
    const cssWidth = Math.max(1, Math.floor(rawWidth));
    const cssHeight = Math.max(1, Math.floor(rawHeight));
    const dpr = window.devicePixelRatio || 1;

    state.width = cssWidth;
    state.height = cssHeight;
    state.dpr = dpr;
    canvas.width = Math.round(cssWidth * dpr);
    canvas.height = Math.round(cssHeight * dpr);

    if (!state.hasSized) {
      state.hasSized = true;
      state.ball = P.createBall(cssWidth, cssHeight);
    } else if (state.ballMode === 'owned') {
      P.clampBallToBounds(state.ball, cssWidth, cssHeight);
    }
  }

  function spawnLocalBall() {
    cancelDrag();
    clearTrail();
    const baseVersion = state.pendingHandoff ? state.pendingHandoff.ownershipVersion : state.ownershipVersion;
    state.pendingHandoff = null;
    state.ball = P.createBall(state.width, state.height);
    state.ballMode = 'owned';

    const resetAt = Date.now();
    state.ownershipVersion = Math.max(state.ownershipVersion, baseVersion) + 1;
    state.lastResetStamp = { at: resetAt, id: windowId };
    state.lastFrameMs = performance.now();

    if (state.peer) {
      postMessageSafe({
        type: 'RESET_CLAIM',
        senderId: windowId,
        resetAt,
        ownershipVersion: state.ownershipVersion
      });
    }
    updateStatusUI();
  }

  function togglePlayPause() {
    state.isPaused = !state.isPaused;
    state.lastFrameMs = performance.now();
    const at = Date.now();
    state.pauseStamp = { at, id: windowId };
    if (state.peer) {
      postMessageSafe({
        type: 'PAUSE_SYNC',
        senderId: windowId,
        paused: state.isPaused,
        at
      });
    }
    updateStatusUI();
  }

  function toggleTrail() {
    state.trailEnabled = !state.trailEnabled;
    if (!state.trailEnabled) {
      clearTrail();
    }
    updateStatusUI();
  }

  function openSecondWindow() {
    if (state.peer || state.ballMode === 'standby') return;

    const width = Math.max(480, Math.min(720, Math.round(window.outerWidth || 640)));
    const height = Math.max(520, Math.round(window.outerHeight || 720));
    const availLeft = typeof window.screen.availLeft === 'number' ? window.screen.availLeft : 0;
    const availWidth = window.screen.availWidth || 1366;

    let left = Math.round(window.screenX + (window.outerWidth || width) + 8);
    if (left + width > availLeft + availWidth) {
      left = Math.max(availLeft, Math.round(window.screenX - width - 8));
    }
    const top = Math.round(window.screenY);

    const popup = window.open(window.location.href, '_blank', `width=${width},height=${height},left=${left},top=${top}`);
    if (!popup || popup.closed) {
      showNotice(
        'Popup blocked by your browser. Allow popups for this page or copy and open this URL in a second window.',
        true
      );
    } else {
      hideNotice();
    }
  }

  function getCanvasPoint(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    return { x: clientX - rect.left, y: clientY - rect.top };
  }

  function appendDragSample(x, y, nowMs) {
    const samples = state.drag.samples;
    const prev = samples[samples.length - 1];
    if (!prev || Math.hypot(x - prev.x, y - prev.y) >= 0.5) {
      samples.push({ x, y, t: nowMs });
      if (samples.length > 16) samples.shift();
    }
  }

  function handlePointerDown(event) {
    if (state.ballMode !== 'owned') return;
    if (event.button !== undefined && event.button !== 0 && event.pointerType === 'mouse') return;

    const pt = getCanvasPoint(event.clientX, event.clientY);
    const hitSlack = event.pointerType === 'touch' ? 18 : 12;
    if (Math.hypot(pt.x - state.ball.x, pt.y - state.ball.y) > state.ball.radius + hitSlack) {
      return;
    }

    event.preventDefault();
    const now = performance.now();
    state.drag.active = true;
    state.drag.pointerId = event.pointerId;
    state.drag.offsetX = state.ball.x - pt.x;
    state.drag.offsetY = state.ball.y - pt.y;
    state.drag.samples = [{ x: pt.x + state.drag.offsetX, y: pt.y + state.drag.offsetY, t: now }];
    state.drag.previewVx = 0;
    state.drag.previewVy = 0;
    state.ball.vx = 0;
    state.ball.vy = 0;
    clearTrail();

    try {
      canvas.setPointerCapture(event.pointerId);
    } catch {
      // Fallback handled by window pointer listeners
    }
    canvas.style.cursor = 'grabbing';
  }

  function handlePointerMove(event) {
    const pt = getCanvasPoint(event.clientX, event.clientY);

    if (!state.drag.active) {
      if (state.ballMode === 'owned') {
        const hover = Math.hypot(pt.x - state.ball.x, pt.y - state.ball.y) <= state.ball.radius + 10;
        canvas.style.cursor = hover ? 'grab' : 'default';
      } else {
        canvas.style.cursor = 'default';
      }
      return;
    }

    if (event.pointerId !== state.drag.pointerId) return;
    const now = performance.now();
    const rawX = pt.x + state.drag.offsetX;
    const rawY = pt.y + state.drag.offsetY;

    state.ball.x = rawX;
    state.ball.y = rawY;
    P.clampBallToBounds(state.ball, state.width, state.height);

    appendDragSample(rawX, rawY, now);
    const preview = P.computeFlickVelocity(state.drag.samples, now);
    state.drag.previewVx = preview.vx;
    state.drag.previewVy = preview.vy;
  }

  function finishDrag(event, cancelled) {
    if (!state.drag.active) return;
    if (event && event.pointerId !== undefined && event.pointerId !== state.drag.pointerId) return;

    const now = performance.now();
    if (!cancelled && event && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
      const pt = getCanvasPoint(event.clientX, event.clientY);
      const rawX = pt.x + state.drag.offsetX;
      const rawY = pt.y + state.drag.offsetY;
      state.ball.x = rawX;
      state.ball.y = rawY;
      P.clampBallToBounds(state.ball, state.width, state.height);
      appendDragSample(rawX, rawY, now);
      const launch = P.computeFlickVelocity(state.drag.samples, now);
      state.ball.vx = launch.vx;
      state.ball.vy = launch.vy;
    } else {
      state.ball.vx = 0;
      state.ball.vy = 0;
    }

    cancelDrag();
    state.lastFrameMs = now;
  }

  function updateDiagnostics() {
    if (!ui.diagBody) return;
    const g = state.geom;
    const lines = [
      `Window ID: ${shortLabel(windowId)} (${windowId.slice(0, 8)})`,
      `Mode: ${state.ballMode} | Version: ${state.ownershipVersion} | Transfers: ${state.transferCount}`
    ];
    if (g) {
      lines.push(
        `Screen: (${Math.round(g.screenX)}, ${Math.round(g.screenY)}) ${g.outerWidth}x${g.outerHeight}`,
        `Canvas Desktop: (${g.canvasX.toFixed(1)}, ${g.canvasY.toFixed(1)}) ${Math.round(g.canvasWidth)}x${Math.round(g.canvasHeight)}`,
        `Chrome Offset: L=${g.chromeLeft.toFixed(1)} T=${g.chromeTop.toFixed(1)} | DPR=${g.dpr}`
      );
    }
    if (state.peer && state.alignment) {
      lines.push(
        `Peer ID: ${shortLabel(state.peer.id)} | ${state.alignment.orientation} (${state.alignment.role})`,
        `Gap: win=${state.alignment.windowGap}px, canvas=${state.alignment.canvasGap}px | Overlap: ${state.alignment.overlapSpan}px`
      );
    } else {
      lines.push('Peer: None');
    }
    ui.diagBody.textContent = lines.join('\n');
  }

  function formatRoleLabel() {
    if (state.ballMode === 'standby') return 'Standby';
    if (!state.peer || !state.alignment) return 'Solo';
    const r = state.alignment.role;
    return r.charAt(0).toUpperCase() + r.slice(1);
  }

  function updateStatusUI(disconnectReason) {
    const roleLabel = formatRoleLabel();
    ui.metricRole.textContent = roleLabel;

    if (!channelSupported) {
      ui.connectionPill.dataset.state = 'unsupported';
      ui.connectionText.textContent = 'Single window';
      ui.openWindowBtn.disabled = false;
      ui.openWindowBtn.textContent = 'Open Second Window';
      ui.stageHint.hidden = false;
      ui.stageHint.textContent = 'Drag and release the ball to launch it. Cross-window sync is unavailable here.';
    } else if (state.ballMode === 'standby') {
      ui.connectionPill.dataset.state = 'observer';
      ui.connectionText.textContent = 'Standby · Pair active';
      ui.openWindowBtn.disabled = true;
      ui.openWindowBtn.textContent = 'Pair Active';
      ui.stageHint.hidden = false;
      ui.stageHint.textContent = 'Two windows are already connected. Close an active window to connect this one.';
    } else if (state.peer && state.alignment) {
      ui.connectionPill.dataset.state = 'connected';
      const ballLocation = state.ballMode === 'owned' ? 'Ball here' : `Ball in ${state.alignment.portalSide}`;
      ui.connectionText.textContent = state.alignment.aligned
        ? `Connected · ${ballLocation}`
        : `Connected · Align windows`;
      ui.openWindowBtn.disabled = true;
      ui.openWindowBtn.textContent = '2 Windows Connected';
      ui.stageHint.hidden = state.alignment.aligned;
      if (!state.alignment.aligned) {
        ui.stageHint.textContent = state.alignment.guidance;
      }
    } else {
      ui.connectionPill.dataset.state = 'waiting';
      ui.connectionText.textContent = 'Waiting for peer';
      ui.openWindowBtn.disabled = false;
      ui.openWindowBtn.textContent = 'Open Second Window';
      ui.stageHint.hidden = false;
      ui.stageHint.textContent =
        disconnectReason === 'timeout' || disconnectReason === 'closed'
          ? state.ballMode === 'owned'
            ? 'Second window closed. Solid walls restored.'
            : 'Second window closed. Solid walls restored — press Reset Ball (R) to spawn here.'
          : 'Drag and release the ball to launch it, then click Open Second Window.';
    }

    ui.playPauseBtn.textContent = state.isPaused ? 'Play' : 'Pause';
    ui.playPauseBtn.setAttribute('aria-pressed', String(state.isPaused));
    ui.trailBtn.textContent = state.trailEnabled ? 'Trail: On' : 'Trail: Off';
    ui.trailBtn.setAttribute('aria-pressed', String(state.trailEnabled));
    updateDiagnostics();
  }

  function setMetricText(el, key, value) {
    if (value !== state[key]) {
      state[key] = value;
      el.textContent = value;
    }
  }

  function updateTelemetry() {
    let posText;
    let speedText;
    if (state.ballMode === 'standby') {
      posText = 'Standby';
      speedText = '—';
    } else if (state.ballMode !== 'owned') {
      posText = state.alignment ? `In ${state.alignment.portalSide}` : 'In peer';
      speedText = '—';
    } else {
      const vx = state.drag.active ? state.drag.previewVx : state.ball.vx;
      const vy = state.drag.active ? state.drag.previewVy : state.ball.vy;
      posText = `${Math.round(state.ball.x)}, ${Math.round(state.ball.y)} px`;
      speedText = `${Math.round(Math.hypot(vx, vy))} px/s`;
    }

    setMetricText(ui.metricPos, 'lastPosText', posText);
    setMetricText(ui.metricSpeed, 'lastSpeedText', speedText);
    setMetricText(ui.metricTransfers, 'lastTransfersText', String(state.transferCount));
  }

  function drawPortalIndicator(alignment, nowMs) {
    if (!alignment || !alignment.aligned) return;

    const side = alignment.portalSide;
    const isHoriz = side === 'left' || side === 'right';
    const isStartEdge = side === 'left' || side === 'top';
    const rgb = isStartEdge ? '37, 99, 235' : '124, 58, 237';
    const hex = isStartEdge ? '#2563EB' : '#7C3AED';
    const w = state.width;
    const h = state.height;
    const start = Math.max(0, alignment.portalStart);
    const end = Math.min(isHoriz ? h : w, alignment.portalEnd);
    const span = end - start;
    if (span <= 0) return;

    let pulseAlpha = 0;
    let rippleT = -1;
    const reducedMotion = motionQuery ? motionQuery.matches : false;
    if (state.portalPulse && state.portalPulse.side === side) {
      const elapsed = nowMs - state.portalPulse.startMs;
      if (elapsed >= 0 && elapsed < PULSE_DURATION_MS) {
        const t = elapsed / PULSE_DURATION_MS;
        pulseAlpha = (1 - t) * 0.2;
        if (!reducedMotion) rippleT = t;
      } else {
        state.portalPulse = null;
      }
    }

    const depth = 16;
    const peakAlpha = (0.14 + pulseAlpha).toFixed(3);
    const grad = isHoriz
      ? ctx.createLinearGradient(isStartEdge ? 0 : w - depth, 0, isStartEdge ? depth : w, 0)
      : ctx.createLinearGradient(0, isStartEdge ? 0 : h - depth, 0, isStartEdge ? depth : h);
    grad.addColorStop(isStartEdge ? 0 : 1, `rgba(${rgb}, ${peakAlpha})`);
    grad.addColorStop(isStartEdge ? 1 : 0, `rgba(${rgb}, 0)`);

    ctx.fillStyle = grad;
    if (isHoriz) {
      ctx.fillRect(isStartEdge ? 0 : w - depth, start, depth, span);
    } else {
      ctx.fillRect(start, isStartEdge ? 0 : h - depth, span, depth);
    }

    const edgeCoord = isStartEdge ? 1.5 : (isHoriz ? w : h) - 1.5;
    const mid = start + span * 0.5;
    const tipBase = isStartEdge ? 6 : (isHoriz ? w : h) - 6;
    const tipPeak = isStartEdge ? 10 : (isHoriz ? w : h) - 10;

    ctx.save();
    ctx.strokeStyle = hex;
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.beginPath();
    if (isHoriz) {
      ctx.moveTo(edgeCoord, start + 2);
      ctx.lineTo(edgeCoord, end - 2);
    } else {
      ctx.moveTo(start + 2, edgeCoord);
      ctx.lineTo(end - 2, edgeCoord);
    }
    ctx.stroke();

    ctx.strokeStyle = `rgba(${rgb}, 0.55)`;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    if (isHoriz) {
      ctx.moveTo(tipBase, mid - 5);
      ctx.lineTo(tipPeak, mid);
      ctx.lineTo(tipBase, mid + 5);
    } else {
      ctx.moveTo(mid - 5, tipBase);
      ctx.lineTo(mid, tipPeak);
      ctx.lineTo(mid + 5, tipBase);
    }
    ctx.stroke();

    if (rippleT >= 0 && state.portalPulse) {
      const rx = isHoriz ? (isStartEdge ? 0 : w) : state.portalPulse.pos;
      const ry = isHoriz ? state.portalPulse.pos : (isStartEdge ? 0 : h);
      ctx.strokeStyle = `rgba(${rgb}, ${((1 - rippleT) * 0.45).toFixed(3)})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(rx, ry, 12 + rippleT * 30, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawTrail() {
    if (!state.trailEnabled || state.trailCount < 2) return;
    const oldestIndex = (state.trailHead - state.trailCount + TRAIL_CAPACITY) % TRAIL_CAPACITY;

    for (let i = 0; i < state.trailCount; i++) {
      const idx = (oldestIndex + i) % TRAIL_CAPACITY;
      const pt = state.trail[idx];
      const progress = (i + 1) / state.trailCount;
      const radius = state.ball.radius * (0.22 + progress * 0.42);
      const alpha = progress * 0.24;

      ctx.fillStyle = `rgba(255, 101, 66, ${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function drawDragVector() {
    if (!state.drag.active) return;
    const { x, y, radius } = state.ball;

    ctx.save();
    ctx.strokeStyle = 'rgba(255, 101, 66, 0.4)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(x, y, radius + 6, 0, Math.PI * 2);
    ctx.stroke();

    const speed = Math.hypot(state.drag.previewVx, state.drag.previewVy);
    if (speed >= 25) {
      const ux = state.drag.previewVx / speed;
      const uy = state.drag.previewVy / speed;
      const len = Math.min(110, Math.max(24, speed * 0.08));
      const startX = x + ux * (radius + 6);
      const startY = y + uy * (radius + 6);
      const endX = startX + ux * len;
      const endY = startY + uy * len;

      ctx.strokeStyle = '#FF6542';
      ctx.lineWidth = 2.2;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(startX, startY);
      ctx.lineTo(endX, endY);
      ctx.stroke();

      ctx.setLineDash([]);
      const angle = Math.atan2(uy, ux);
      const head = 8;
      ctx.fillStyle = '#FF6542';
      ctx.beginPath();
      ctx.moveTo(endX, endY);
      ctx.lineTo(endX - head * Math.cos(angle - 0.45), endY - head * Math.sin(angle - 0.45));
      ctx.lineTo(endX - head * Math.cos(angle + 0.45), endY - head * Math.sin(angle + 0.45));
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  function drawBall() {
    const { x, y, radius } = state.ball;

    ctx.save();
    ctx.shadowColor = 'rgba(32, 36, 44, 0.16)';
    ctx.shadowBlur = 8;
    ctx.shadowOffsetY = 3;

    ctx.fillStyle = '#FF6542';
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    ctx.strokeStyle = '#D94A2A';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(x, y, radius - 0.5, 0, Math.PI * 2);
    ctx.stroke();

    ctx.fillStyle = 'rgba(255, 255, 255, 0.58)';
    ctx.beginPath();
    ctx.arc(x - radius * 0.32, y - radius * 0.34, radius * 0.24, 0, Math.PI * 2);
    ctx.fill();
  }

  function renderFrame(nowMs) {
    ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, state.width, state.height);

    if (state.dotPattern) {
      ctx.fillStyle = state.dotPattern;
      ctx.fillRect(0, 0, state.width, state.height);
    }

    if (state.peer && state.alignment) {
      drawPortalIndicator(state.alignment, nowMs);
    }

    if (state.ballMode === 'owned') {
      drawTrail();
      drawDragVector();
      drawBall();
    }
  }

  function initiateHandoff(crossing, nowMs) {
    if (!state.peer) return;
    const ballSnapshot = { ...state.ball };
    cancelDrag();
    clearTrail();
    state.ballMode = 'transferring';

    const desktopPos = P.canvasToDesktop(state.geom, crossing.x, crossing.y);
    const transferId = generateId();
    const nextVersion = state.ownershipVersion + 1;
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

    state.portalPulse = {
      side: crossing.direction,
      pos: crossing.direction === 'left' || crossing.direction === 'right' ? crossing.y : crossing.x,
      startMs: nowMs
    };

    state.pendingHandoff = {
      transferId,
      targetId: state.peer.id,
      ownershipVersion: nextVersion,
      message,
      sentAtMs: nowMs,
      lastAttemptMs: nowMs,
      attempts: 1,
      ballSnapshot
    };

    postMessageSafe(message);
    updateStatusUI();
  }

  function tick(nowMs) {
    if (state.tornDown) return;

    const dt = (nowMs - state.lastFrameMs) / 1000;
    state.lastFrameMs = nowMs;

    if (state.ballMode === 'owned' && !state.isPaused && !state.drag.active) {
      const activePortal =
        state.peer && state.alignment && state.alignment.aligned
          ? {
              side: state.alignment.portalSide,
              start: state.alignment.portalStart,
              end: state.alignment.portalEnd
            }
          : null;

      const crossing = P.stepBallPhysics(state.ball, dt, state.width, state.height, activePortal);
      if (crossing && activePortal) {
        initiateHandoff(crossing, nowMs);
      } else if (state.trailEnabled) {
        state.trailAccum += Math.min(Math.max(dt, 0), 0.05);
        if (state.trailAccum >= 0.016) {
          state.trailAccum = 0;
          pushTrailPoint(state.ball.x, state.ball.y);
        }
      }
    }

    renderFrame(nowMs);
    updateTelemetry();
    state.rafId = requestAnimationFrame(tick);
  }

  function handleKeyDown(event) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;

    if (event.key === 'Escape') {
      if (ui.helpDialog.open) {
        ui.helpDialog.close();
      } else if (state.drag.active) {
        finishDrag(null, true);
      }
      return;
    }

    if (ui.helpDialog.open) return;

    const target = event.target;
    const isEditable = target && target.closest('input, textarea, select, [contenteditable]');
    if (isEditable) return;

    if (event.code === 'Space') {
      if (target && target.closest('button, a')) return;
      event.preventDefault();
      togglePlayPause();
    } else if (event.key === 'r' || event.key === 'R') {
      event.preventDefault();
      spawnLocalBall();
    } else if (event.key === 't' || event.key === 'T') {
      event.preventDefault();
      toggleTrail();
    }
  }

  let goodbyeSent = false;

  function sendGoodbyeOnce() {
    if (goodbyeSent || state.tornDown) return;
    goodbyeSent = true;
    postMessageSafe({ type: 'GOODBYE', senderId: windowId });
  }

  function teardown() {
    if (state.tornDown) return;
    sendGoodbyeOnce();
    state.tornDown = true;

    clearHelloRetries();
    cancelDrag();

    if (state.rafId !== null) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    if (state.maintenanceId !== null) {
      clearInterval(state.maintenanceId);
      state.maintenanceId = null;
    }
    if (state.resizeObserver) {
      state.resizeObserver.disconnect();
      state.resizeObserver = null;
    }
    if (state.channel) {
      state.channel.removeEventListener('message', handleChannelMessage);
      try {
        state.channel.close();
      } catch {
        // Ignore already-closed channel
      }
      state.channel = null;
    }
  }

  function bindEvents() {
    ui.openWindowBtn.addEventListener('click', openSecondWindow);
    ui.playPauseBtn.addEventListener('click', togglePlayPause);
    ui.resetBtn.addEventListener('click', spawnLocalBall);
    ui.trailBtn.addEventListener('click', toggleTrail);

    ui.helpBtn.addEventListener('click', () => {
      updateDiagnostics();
      if (!ui.helpDialog.open) ui.helpDialog.showModal();
    });
    ui.closeHelpBtn.addEventListener('click', () => ui.helpDialog.close());
    ui.helpDialog.addEventListener('click', (event) => {
      if (event.target === ui.helpDialog) ui.helpDialog.close();
    });

    ui.dismissNoticeBtn.addEventListener('click', hideNotice);
    ui.copyUrlBtn.addEventListener('click', () => {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(window.location.href).then(
          () => {
            ui.copyUrlBtn.textContent = 'Copied';
            setTimeout(() => {
              ui.copyUrlBtn.textContent = 'Copy URL';
            }, 1500);
          },
          () => showNotice(`Copy this URL manually: ${window.location.href}`, false)
        );
      } else {
        showNotice(`Copy this URL manually: ${window.location.href}`, false);
      }
    });

    canvas.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', (event) => finishDrag(event, false));
    window.addEventListener('pointercancel', (event) => finishDrag(event, true));
    canvas.addEventListener('lostpointercapture', () => {
      if (state.drag.active) finishDrag(null, true);
    });

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('beforeunload', sendGoodbyeOnce);
    window.addEventListener('pagehide', teardown);

    if (typeof ResizeObserver === 'function') {
      state.resizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          syncCanvasSize(entry.contentRect.width, entry.contentRect.height);
        }
        refreshGeometry(true);
      });
      state.resizeObserver.observe(stageFrame);
    } else {
      window.addEventListener('resize', () => {
        syncCanvasSize(stageFrame.clientWidth, stageFrame.clientHeight);
        refreshGeometry(true);
      });
    }
  }

  function init() {
    buildDotPattern();
    syncCanvasSize(stageFrame.clientWidth, stageFrame.clientHeight);
    bindEvents();
    refreshGeometry(false);
    initChannel();
    updateStatusUI();
    state.maintenanceId = setInterval(runPeriodicMaintenance, MAINTENANCE_MS);
    state.lastFrameMs = performance.now();
    state.rafId = requestAnimationFrame(tick);
  }

  init();
})();
