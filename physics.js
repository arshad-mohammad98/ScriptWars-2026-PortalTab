(() => {
  'use strict';

  const BALL_RADIUS = 18;
  const MAX_FRAME_DT = 0.05;
  const MAX_LAUNCH_SPEED = 1600;
  const MIN_FLICK_SPEED = 25;
  const MIN_FLICK_DISTANCE = 4;
  const FLICK_WINDOW_MS = 110;
  const MAX_IDLE_BEFORE_RELEASE_MS = 100;
  const MIN_EFFECTIVE_DT = 0.012;
  const MIN_WINDOW_GAP = -48;
  const MAX_WINDOW_GAP = 80;
  const MIN_PORTAL_OVERLAP = BALL_RADIUS * 2.2;

  function createBall(width, height) {
    const safeW = Math.max(BALL_RADIUS * 2, width);
    const safeH = Math.max(BALL_RADIUS * 2, height);
    return {
      x: safeW * 0.5,
      y: safeH * 0.5,
      vx: 240,
      vy: -175,
      radius: BALL_RADIUS
    };
  }

  function clampBallToBounds(ball, width, height) {
    const minX = ball.radius;
    const maxX = Math.max(minX, width - ball.radius);
    const minY = ball.radius;
    const maxY = Math.max(minY, height - ball.radius);
    ball.x = Math.min(maxX, Math.max(minX, ball.x));
    ball.y = Math.min(maxY, Math.max(minY, ball.y));
  }

  function inPortalSpan(coord, radius, portal) {
    return coord >= portal.start + radius && coord <= portal.end - radius;
  }

  function bouncePortalLip(ball, portal, axis) {
    const min = portal.start + ball.radius;
    const max = portal.end - ball.radius;
    const vKey = axis === 'x' ? 'vx' : 'vy';
    if (ball[axis] < min && ball[vKey] < 0) {
      ball[axis] = min + (min - ball[axis]);
      ball[vKey] = -ball[vKey];
    } else if (ball[axis] > max && ball[vKey] > 0) {
      ball[axis] = max - (ball[axis] - max);
      ball[vKey] = -ball[vKey];
    }
  }

  function stepBallPhysics(ball, rawDt, width, height, portal) {
    if (width <= 0 || height <= 0) return null;
    const dt = Math.min(Math.max(rawDt, 0), MAX_FRAME_DT);
    if (dt === 0) return null;

    const r = ball.radius;
    const minX = r;
    const maxX = Math.max(minX, width - r);
    const minY = r;
    const maxY = Math.max(minY, height - r);

    const maxStepDist = Math.max(4, r * 0.4);
    const travelDist = Math.hypot(ball.vx, ball.vy) * dt;
    const steps = Math.max(1, Math.min(32, Math.ceil(travelDist / maxStepDist)));
    const subDt = dt / steps;
    const side = portal ? portal.side : null;

    for (let i = 0; i < steps; i++) {
      const prevX = ball.x;
      const prevY = ball.y;
      ball.x += ball.vx * subDt;
      ball.y += ball.vy * subDt;

      // Resolve portal-lip bounces before solid walls when already inside a portal throat
      if ((side === 'left' && prevX < minX) || (side === 'right' && prevX > maxX)) {
        bouncePortalLip(ball, portal, 'y');
      }
      if ((side === 'top' && prevY < minY) || (side === 'bottom' && prevY > maxY)) {
        bouncePortalLip(ball, portal, 'x');
      }

      if (side === 'left' && ball.vx < 0 && inPortalSpan(ball.y, r, portal)) {
        if (ball.x <= 0) return { direction: 'left', x: 0, y: ball.y, overshoot: -ball.x };
      } else if (ball.x <= minX && ball.vx < 0) {
        ball.x = Math.min(maxX, minX + (minX - ball.x));
        ball.vx = -ball.vx;
      }

      if (side === 'right' && ball.vx > 0 && inPortalSpan(ball.y, r, portal)) {
        if (ball.x >= width) return { direction: 'right', x: width, y: ball.y, overshoot: ball.x - width };
      } else if (ball.x >= maxX && ball.vx > 0) {
        ball.x = Math.max(minX, maxX - (ball.x - maxX));
        ball.vx = -ball.vx;
      }

      if (side === 'top' && ball.vy < 0 && inPortalSpan(ball.x, r, portal)) {
        if (ball.y <= 0) return { direction: 'top', x: ball.x, y: 0, overshoot: -ball.y };
      } else if (ball.y <= minY && ball.vy < 0) {
        ball.y = Math.min(maxY, minY + (minY - ball.y));
        ball.vy = -ball.vy;
      }

      if (side === 'bottom' && ball.vy > 0 && inPortalSpan(ball.x, r, portal)) {
        if (ball.y >= height) return { direction: 'bottom', x: ball.x, y: height, overshoot: ball.y - height };
      } else if (ball.y >= maxY && ball.vy > 0) {
        ball.y = Math.max(minY, maxY - (ball.y - maxY));
        ball.vy = -ball.vy;
      }
    }

    return null;
  }

  function computeFlickVelocity(samples, nowMs) {
    if (!samples || samples.length < 2) return { vx: 0, vy: 0 };

    const cutoff = nowMs - FLICK_WINDOW_MS;
    let startIdx = samples.length - 1;
    while (startIdx > 0 && samples[startIdx - 1].t >= cutoff) {
      startIdx--;
    }

    const first = samples[startIdx];
    const last = samples[samples.length - 1];
    if (nowMs - last.t > MAX_IDLE_BEFORE_RELEASE_MS) return { vx: 0, vy: 0 };

    const dx = last.x - first.x;
    const dy = last.y - first.y;
    if (Math.hypot(dx, dy) < MIN_FLICK_DISTANCE) return { vx: 0, vy: 0 };

    const rawDt = (last.t - first.t) / 1000;
    if (rawDt <= 0) return { vx: 0, vy: 0 };

    const effectiveDt = Math.max(rawDt, MIN_EFFECTIVE_DT);
    let vx = dx / effectiveDt;
    let vy = dy / effectiveDt;
    const speed = Math.hypot(vx, vy);

    if (speed < MIN_FLICK_SPEED) return { vx: 0, vy: 0 };
    if (speed > MAX_LAUNCH_SPEED) {
      const scale = MAX_LAUNCH_SPEED / speed;
      vx *= scale;
      vy *= scale;
    }

    return { vx, vy };
  }

  function measureWindowGeometry(canvas) {
    const rect = canvas.getBoundingClientRect();
    const chromeX = Math.max(0, window.outerWidth - window.innerWidth);
    const chromeLeft = chromeX * 0.5;
    const chromeY = Math.max(0, window.outerHeight - window.innerHeight);
    const chromeTop = Math.max(0, chromeY - Math.min(chromeLeft, chromeY));

    return {
      screenX: window.screenX,
      screenY: window.screenY,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      outerWidth: window.outerWidth,
      outerHeight: window.outerHeight,
      dpr: window.devicePixelRatio || 1,
      chromeLeft,
      chromeTop,
      canvasLeft: rect.left,
      canvasTop: rect.top,
      canvasWidth: rect.width,
      canvasHeight: rect.height,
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

  function computeAxisMetrics(localWinPos, localWinSize, peerWinPos, peerWinSize, localCvsPos, localCvsSize, peerCvsPos, peerCvsSize, localOverlapPos, localOverlapSize, peerOverlapPos, peerOverlapSize, localId, peerId) {
    const localCenter = localCvsPos + localCvsSize * 0.5;
    const peerCenter = peerCvsPos + peerCvsSize * 0.5;
    const isFirst = localCenter < peerCenter || (localCenter === peerCenter && localId < peerId);

    const windowGap = isFirst
      ? peerWinPos - (localWinPos + localWinSize)
      : localWinPos - (peerWinPos + peerWinSize);
    const canvasGap = isFirst
      ? peerCvsPos - (localCvsPos + localCvsSize)
      : localCvsPos - (peerCvsPos + peerCvsSize);

    const overlapStart = Math.max(localOverlapPos, peerOverlapPos);
    const overlapEnd = Math.min(localOverlapPos + localOverlapSize, peerOverlapPos + peerOverlapSize);
    const overlapSpan = overlapEnd - overlapStart;

    const valid = windowGap >= MIN_WINDOW_GAP && windowGap <= MAX_WINDOW_GAP && overlapSpan >= MIN_PORTAL_OVERLAP;
    const portalStart = Math.max(0, overlapStart - localOverlapPos);
    const portalEnd = Math.min(localOverlapSize, overlapEnd - localOverlapPos);

    return { isFirst, windowGap, canvasGap, overlapSpan, valid, portalStart, portalEnd };
  }

  function analyzePeerAlignment(localGeom, peerGeom, localId, peerId, prevOrientation) {
    const h = computeAxisMetrics(
      localGeom.screenX, localGeom.outerWidth, peerGeom.screenX, peerGeom.outerWidth,
      localGeom.canvasX, localGeom.canvasWidth, peerGeom.canvasX, peerGeom.canvasWidth,
      localGeom.canvasY, localGeom.canvasHeight, peerGeom.canvasY, peerGeom.canvasHeight,
      localId, peerId
    );
    const v = computeAxisMetrics(
      localGeom.screenY, localGeom.outerHeight, peerGeom.screenY, peerGeom.outerHeight,
      localGeom.canvasY, localGeom.canvasHeight, peerGeom.canvasY, peerGeom.canvasHeight,
      localGeom.canvasX, localGeom.canvasWidth, peerGeom.canvasX, peerGeom.canvasWidth,
      localId, peerId
    );

    let orientation = 'horizontal';
    if (h.valid) {
      orientation = 'horizontal';
    } else if (v.valid) {
      orientation = 'vertical';
    } else {
      const dx = Math.abs(peerGeom.canvasX + peerGeom.canvasWidth * 0.5 - (localGeom.canvasX + localGeom.canvasWidth * 0.5));
      const dy = Math.abs(peerGeom.canvasY + peerGeom.canvasHeight * 0.5 - (localGeom.canvasY + localGeom.canvasHeight * 0.5));
      if ((prevOrientation === 'vertical' && dy + 24 >= dx) || dy > dx + 24) {
        orientation = 'vertical';
      }
    }

    const active = orientation === 'horizontal' ? h : v;
    const role = orientation === 'horizontal'
      ? (active.isFirst ? 'left' : 'right')
      : (active.isFirst ? 'top' : 'bottom');
    const portalSide = orientation === 'horizontal'
      ? (active.isFirst ? 'right' : 'left')
      : (active.isFirst ? 'bottom' : 'top');

    let guidance = '';
    if (!active.valid) {
      if (active.windowGap > MAX_WINDOW_GAP) {
        guidance = orientation === 'horizontal'
          ? `Windows are ${Math.round(active.windowGap)}px apart. Slide them side by side.`
          : `Windows are ${Math.round(active.windowGap)}px apart vertically. Stack them closer.`;
      } else if (active.windowGap < MIN_WINDOW_GAP) {
        guidance = orientation === 'horizontal'
          ? 'Windows overlap horizontally. Place them side by side.'
          : 'Windows overlap vertically. Stack them edge to edge.';
      } else {
        guidance = orientation === 'horizontal'
          ? 'Align windows vertically so their edges overlap.'
          : 'Align windows horizontally so their edges overlap.';
      }
    }

    return {
      orientation,
      role,
      portalSide,
      aligned: active.valid,
      windowGap: Math.round(active.windowGap),
      canvasGap: Math.round(active.canvasGap),
      overlapSpan: Math.round(active.overlapSpan),
      portalStart: active.portalStart,
      portalEnd: active.portalEnd,
      guidance
    };
  }

  window.PortalPhysics = {
    BALL_RADIUS,
    createBall,
    clampBallToBounds,
    stepBallPhysics,
    computeFlickVelocity,
    measureWindowGeometry,
    canvasToDesktop,
    desktopToCanvas,
    analyzePeerAlignment
  };
})();
