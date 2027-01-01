(() => {
  'use strict';

  const OVERLAY_ID = 'yt-pngtuber-overlay';
  const BASE_SIZE_PX = 180;
  const MIN_SCALE = 25;
  const MAX_SCALE = 400;

  const DEFAULT_SETTINGS = {
    mode: 'pngtuber',        // 'pngtuber' | 'ncs'
    inputSource: 'youtube',  // 'youtube' | 'mic'
    micGain: 130,            // 50 - 300 (%) microphone boost
    visible: true,
    strictVocal: true,       // Drum/percussion rejection via spectral tonality & band ratios
    talkThreshold: 14,
    loudThreshold: 48,
    holdMs: 140,
    scale: 100,
    flipped: false,
    bounce: true,
    clickThrough: false,
    x: 0.78,
    y: 0.56,
    // NCS 3D Particle Sphere settings
    ncsColor: '#f2ff49',
    ncsSource: 'voice',      // 'voice' | 'all'
    ncsBounce: 150,          // 0 - 250 (%) spring bounce intensity
    ncsReactivity: 130,      // 30 - 250 (%) surface wave deformation
    ncsSpeed: 100            // 0 - 250 (%) rotation speed
  };

  const DEFAULT_SPRITES = {
    idle: null,
    talking: null,
    loud: null,
    idleBlink: null,
    talkingBlink: null,
    idleAlt1: null,
    idleAlt2: null
  };

  const FALLBACK_IDLE = chrome.runtime.getURL('assets/default-idle.png');
  const FALLBACK_TALK = chrome.runtime.getURL('assets/default-talk.png');

  // Guard WeakMap / WeakSet so createMediaElementSource is never called twice on the same <video>
  const videoAudioMap = new WeakMap();
  const failedVideos = new WeakSet();
  const boundVideos = new WeakSet();

  let settings = { ...DEFAULT_SETTINGS };
  let sprites = { ...DEFAULT_SPRITES };

  let currentPlayer = null;
  let currentVideo = null;
  let overlayEl = null;
  let bounceWrapEl = null;
  let imgEl = null;
  let ncsCanvasEl = null;
  let ncsCtx = null;
  let resizeObserver = null;

  // Audio analysis & state machine state
  let rafId = null;
  let currentState = 'idle'; // 'idle' | 'talking' | 'loud'
  let currentLevel = 0;
  let smoothedVocalLevel = 0;
  let prevVocalRms = 0;
  let lastTalkTime = 0;
  let lastLoudTime = 0;
  let currentImgSrc = '';

  // Blinking state
  let isBlinking = false;
  let blinkScheduleTimer = null;
  let blinkEndTimer = null;

  // Idle Action / Animation state (idleAlt1 / idleAlt2)
  let activeIdleAlt = null; // null | 'idleAlt1' | 'idleAlt2'
  let lastIdleAltKey = null;
  let idleAltStartTimer = null;
  let idleAltEndTimer = null;

  // Drag / resize interaction state
  let isInteracting = false;
  let attachDebounceTimer = null;

  // Microphone audio hook state
  let micHook = null;
  let micStatus = 'idle'; // 'idle' | 'requesting' | 'active' | 'denied' | 'error'
  let micError = '';
  let micStartPromise = null;

  // NCS 3D Sphere precomputed geometry & state
  const NCS_LAT_RINGS = 38;
  const NCS_LON_DOTS = 56;
  const ncsVertices = [];
  const ncsSpectrum32 = new Float32Array(32);
  let ncsTime = 0;
  let ncsLastFrameMs = 0;
  let ncsSmoothBass = 0;
  let ncsSmoothMid = 0;
  let ncsSmoothHigh = 0;
  let ncsSpringScale = 1;
  let ncsSpringVel = 0;
  let ncsRgb = { r: 242, g: 255, b: 73 };

  function buildNcsSphereGeometry() {
    ncsVertices.length = 0;
    for (let i = 1; i < NCS_LAT_RINGS; i++) {
      const v = i / NCS_LAT_RINGS;
      const theta = v * Math.PI; // 0..PI
      const sinTheta = Math.sin(theta);
      const cosTheta = Math.cos(theta);
      // Scale dot count per ring by sin(theta) so poles don't bunch up excessively
      const ringDots = Math.max(10, Math.round(NCS_LON_DOTS * (0.25 + 0.75 * sinTheta)));
      for (let j = 0; j < ringDots; j++) {
        const phi = (j / ringDots) * Math.PI * 2;
        const ux = sinTheta * Math.cos(phi);
        const uy = cosTheta;
        const uz = sinTheta * Math.sin(phi);
        const binIdx = Math.floor(((Math.sin(phi * 2) * 0.5 + 0.5) * 0.6 + v * 0.4) * 31);
        ncsVertices.push({ ux, uy, uz, theta, phi, binIdx });
      }
    }
  }
  buildNcsSphereGeometry();

  function hexToRgb(hex) {
    if (typeof hex !== 'string') return { r: 242, g: 255, b: 73 };
    const clean = hex.replace('#', '').trim();
    if (clean.length !== 6) return { r: 242, g: 255, b: 73 };
    const num = parseInt(clean, 16);
    if (Number.isNaN(num)) return { r: 242, g: 255, b: 73 };
    return {
      r: (num >> 16) & 255,
      g: (num >> 8) & 255,
      b: num & 255
    };
  }

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  function loadStorage() {
    return new Promise((resolve) => {
      chrome.storage.local.get(['settings', 'sprites'], (res) => {
        if (res && res.settings) {
          settings = { ...DEFAULT_SETTINGS, ...res.settings };
          ncsRgb = hexToRgb(settings.ncsColor);
        }
        if (res && res.sprites) {
          sprites = { ...DEFAULT_SPRITES, ...res.sprites };
        }
        resolve();
      });
    });
  }

  function saveSettings(partial) {
    settings = { ...settings, ...partial };
    if (partial.ncsColor) {
      ncsRgb = hexToRgb(settings.ncsColor);
    }
    chrome.storage.local.set({ settings });
  }

  function getSpriteForState(state, blinking) {
    const idleSrc = sprites.idle || FALLBACK_IDLE;
    const talkSrc = sprites.talking || FALLBACK_TALK;

    if (state === 'loud') {
      return sprites.loud || talkSrc;
    }
    if (state === 'talking') {
      if (blinking && sprites.talkingBlink) {
        return sprites.talkingBlink;
      }
      return talkSrc;
    }
    if (activeIdleAlt && sprites[activeIdleAlt]) {
      return sprites[activeIdleAlt];
    }
    if (blinking && sprites.idleBlink) {
      return sprites.idleBlink;
    }
    return idleSrc;
  }

  function updateSpriteImage() {
    if (!imgEl || settings.mode !== 'pngtuber') return;
    const nextSrc = getSpriteForState(currentState, isBlinking);
    if (nextSrc !== currentImgSrc) {
      currentImgSrc = nextSrc;
      imgEl.src = nextSrc;
    }
  }

  function triggerBounce(isLoud) {
    if (!bounceWrapEl || !settings.bounce || settings.mode !== 'pngtuber') return;
    bounceWrapEl.classList.remove('yt-pngtuber-bounce', 'yt-pngtuber-bounce-loud');
    void bounceWrapEl.offsetWidth;
    bounceWrapEl.classList.add(isLoud ? 'yt-pngtuber-bounce-loud' : 'yt-pngtuber-bounce');
  }

  function setState(nextState) {
    if (nextState === currentState) return;
    const prevState = currentState;
    currentState = nextState;

    if (prevState === 'idle' && (nextState === 'talking' || nextState === 'loud')) {
      clearIdleAltTimers();
      triggerBounce(nextState === 'loud');
    } else if (prevState === 'talking' && nextState === 'loud') {
      triggerBounce(true);
    } else if (nextState === 'idle') {
      scheduleNextIdleAlt();
    }

    updateSpriteImage();
  }

  function clearIdleAltTimers() {
    if (idleAltStartTimer) {
      clearTimeout(idleAltStartTimer);
      idleAltStartTimer = null;
    }
    if (idleAltEndTimer) {
      clearTimeout(idleAltEndTimer);
      idleAltEndTimer = null;
    }
    if (activeIdleAlt !== null) {
      activeIdleAlt = null;
      updateSpriteImage();
    }
  }

  function getAvailableIdleAlts() {
    const alts = [];
    if (sprites.idleAlt1) alts.push('idleAlt1');
    if (sprites.idleAlt2) alts.push('idleAlt2');
    return alts;
  }

  function scheduleNextIdleAlt() {
    clearIdleAltTimers();
    if (!settings.visible || settings.mode !== 'pngtuber') return;
    if (currentState !== 'idle') return;

    const alts = getAvailableIdleAlts();
    if (alts.length === 0) return;

    // Wait 2.5 - 5.5 seconds of quiet idle before doing an idle action
    const waitMs = 2500 + Math.random() * 3000;
    idleAltStartTimer = setTimeout(() => {
      idleAltStartTimer = null;
      if (!settings.visible || settings.mode !== 'pngtuber' || currentState !== 'idle') return;

      const currentAlts = getAvailableIdleAlts();
      if (currentAlts.length === 0) return;

      let chosen;
      if (currentAlts.length === 1) {
        chosen = currentAlts[0];
      } else {
        // Alternate or pick randomly with preference for variety
        chosen = (Math.random() < 0.75 && lastIdleAltKey)
          ? currentAlts.find((k) => k !== lastIdleAltKey) || currentAlts[0]
          : currentAlts[Math.floor(Math.random() * currentAlts.length)];
      }

      lastIdleAltKey = chosen;
      activeIdleAlt = chosen;
      updateSpriteImage();

      // Hold the idle action pose/GIF for 2.5 - 5.0 seconds, then return to normal idle
      const durationMs = 2500 + Math.random() * 2500;
      idleAltEndTimer = setTimeout(() => {
        idleAltEndTimer = null;
        activeIdleAlt = null;
        updateSpriteImage();
        scheduleNextIdleAlt();
      }, durationMs);
    }, waitMs);
  }

  function clearBlinkTimers() {
    if (blinkScheduleTimer) {
      clearTimeout(blinkScheduleTimer);
      blinkScheduleTimer = null;
    }
    if (blinkEndTimer) {
      clearTimeout(blinkEndTimer);
      blinkEndTimer = null;
    }
    if (isBlinking) {
      isBlinking = false;
      updateSpriteImage();
    }
  }

  function scheduleNextBlink() {
    clearBlinkTimers();
    if (!settings.visible || settings.mode !== 'pngtuber') return;
    if (!sprites.idleBlink && !sprites.talkingBlink) return;

    const delayMs = 3000 + Math.random() * 3000;
    blinkScheduleTimer = setTimeout(() => {
      blinkScheduleTimer = null;
      if (!settings.visible || settings.mode !== 'pngtuber') return;

      const canBlink =
        (currentState === 'idle' && !activeIdleAlt && Boolean(sprites.idleBlink)) ||
        (currentState === 'talking' && Boolean(sprites.talkingBlink));

      if (canBlink) {
        isBlinking = true;
        updateSpriteImage();
        blinkEndTimer = setTimeout(() => {
          blinkEndTimer = null;
          isBlinking = false;
          updateSpriteImage();
          scheduleNextBlink();
        }, 120);
      } else {
        scheduleNextBlink();
      }
    }, delayMs);
  }

  function resizeNcsCanvas(cssSize) {
    if (!ncsCanvasEl) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetPx = Math.max(64, Math.round(cssSize * dpr));
    if (ncsCanvasEl.width !== targetPx || ncsCanvasEl.height !== targetPx) {
      ncsCanvasEl.width = targetPx;
      ncsCanvasEl.height = targetPx;
    }
  }

  function renderNcsSphere(dtSec, drive, bass, mid, high, spectrum) {
    if (!ncsCtx || !ncsCanvasEl) return;

    const w = ncsCanvasEl.width;
    const h = ncsCanvasEl.height;
    const cx = w * 0.5;
    const cy = h * 0.5;
    // Leave generous headroom so big spring bounces + ripples never clip
    const baseRadius = w * 0.285;

    const bounceAmt = clamp((Number(settings.ncsBounce ?? 150)) / 100, 0, 2.5);
    const reactivity = clamp((Number(settings.ncsReactivity) || 130) / 100, 0.25, 2.5);
    const speed = clamp((Number(settings.ncsSpeed) || 100) / 100, 0, 2.5);

    // Smooth energy envelopes
    ncsSmoothBass += (bass - ncsSmoothBass) * 0.34;
    ncsSmoothMid += (mid - ncsSmoothMid) * 0.32;
    ncsSmoothHigh += (high - ncsSmoothHigh) * 0.30;

    // Damped spring physics for punchy, bouncy-af vocal/beat expansion
    const shapedDrive = Math.pow(clamp(drive, 0, 1.25), 0.72);
    const targetScale = 1 + shapedDrive * 0.36 * bounceAmt;
    const stiffness = 0.42;
    const damping = 0.58;
    ncsSpringVel = (ncsSpringVel + (targetScale - ncsSpringScale) * stiffness) * damping;
    ncsSpringScale = clamp(ncsSpringScale + ncsSpringVel, 0.80, 1.56);

    // Subtle vertical bounce hop coupled to spring velocity
    const hopOffsetY = -Math.max(0, (ncsSpringScale - 1)) * h * 0.08 * Math.min(bounceAmt, 1.6);

    ncsTime += dtSec * (0.7 + speed * 0.85 + shapedDrive * 0.9 * reactivity);

    const rotY = ncsTime * 0.55;
    const rotX = 0.28 + Math.sin(ncsTime * 0.38) * 0.22;
    const cosY = Math.cos(rotY);
    const sinY = Math.sin(rotY);
    const cosX = Math.cos(rotX);
    const sinX = Math.sin(rotX);

    const { r, g, b } = ncsRgb;

    ncsCtx.clearRect(0, 0, w, h);

    // Soft glowing outer rim aura that surges with voice/beat bounce
    const auraRadius = baseRadius * ncsSpringScale * 1.32;
    const auraGrad = ncsCtx.createRadialGradient(
      cx, cy + hopOffsetY, baseRadius * ncsSpringScale * 0.55,
      cx, cy + hopOffsetY, auraRadius
    );
    const auraAlpha = clamp(0.16 + shapedDrive * 0.38 * Math.max(0.5, bounceAmt), 0.14, 0.62);
    auraGrad.addColorStop(0, `rgba(${r}, ${g}, ${b}, 0)`);
    auraGrad.addColorStop(0.64, `rgba(${r}, ${g}, ${b}, ${(auraAlpha * 0.9).toFixed(3)})`);
    auraGrad.addColorStop(0.84, `rgba(${r}, ${g}, ${b}, ${(auraAlpha * 0.45).toFixed(3)})`);
    auraGrad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);

    ncsCtx.globalCompositeOperation = 'source-over';
    ncsCtx.fillStyle = auraGrad;
    ncsCtx.beginPath();
    ncsCtx.arc(cx, cy + hopOffsetY, auraRadius, 0, Math.PI * 2);
    ncsCtx.fill();

    // Additive blending creates the intense glowing rim where edge dots overlap
    ncsCtx.globalCompositeOperation = 'lighter';

    const dotBase = Math.max(0.9, w / 235);
    const focal = 2.6;
    const waveEnergy1 = 0.03 + (ncsSmoothMid * 0.12 + shapedDrive * 0.16);
    const waveEnergy2 = 0.025 + (ncsSmoothBass * 0.11 + shapedDrive * 0.15);
    const waveEnergy3 = 0.018 + (ncsSmoothHigh * 0.08 + shapedDrive * 0.09);

    for (let i = 0; i < ncsVertices.length; i++) {
      const v = ncsVertices[i];
      const specVal = spectrum ? spectrum[v.binIdx] : 0;

      // Multi-lobe organic surface wave deformation
      const w1 = Math.sin(v.phi * 3 + ncsTime * 2.4 + v.theta * 2.2) * waveEnergy1;
      const w2 = Math.cos(v.theta * 4 - ncsTime * 1.9 + v.phi * 2) * waveEnergy2;
      const w3 = Math.sin((v.ux * 4.5 + v.uy * 4.0 - v.uz * 3.5) + ncsTime * 3.0) * waveEnergy3;
      const waveDisp = (w1 + w2 + w3 + specVal * 0.12) * reactivity;

      const rad = ncsSpringScale + waveDisp;
      const sx = v.ux * rad;
      const sy = v.uy * rad;
      const sz = v.uz * rad;

      // Rotate around Y then X
      const rx = sx * cosY - sz * sinY;
      const rz1 = sx * sinY + sz * cosY;
      const ry = sy * cosX - rz1 * sinX;
      const rz = sy * sinX + rz1 * cosX;

      const persp = focal / (focal - rz * 0.42);
      const px = cx + rx * baseRadius * persp;
      const py = cy + hopOffsetY + ry * baseRadius * persp;

      // Fresnel-like rim factor: 1 near silhouette edge, 0 at center
      const zNorm = clamp(rz / Math.max(0.01, rad), -1, 1);
      const rim = 1 - Math.abs(zNorm);
      const isFront = zNorm >= 0;

      let alpha;
      let dotRadius;
      if (rim > 0.66) {
        const rimBoost = (rim - 0.66) / 0.34;
        alpha = clamp(0.36 + rimBoost * 0.60 + shapedDrive * 0.25, 0.24, 0.98);
        dotRadius = dotBase * (1.05 + rimBoost * 0.9 + shapedDrive * 0.25) * persp;
      } else if (isFront) {
        alpha = clamp(0.20 + rim * 0.36 + (specVal * 0.22 + shapedDrive * 0.18), 0.14, 0.72);
        dotRadius = dotBase * (0.74 + rim * 0.42) * persp;
      } else {
        alpha = clamp(0.07 + rim * 0.18, 0.05, 0.28);
        dotRadius = dotBase * 0.64 * persp;
      }

      ncsCtx.fillStyle = `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`;
      ncsCtx.beginPath();
      ncsCtx.arc(px, py, dotRadius, 0, Math.PI * 2);
      ncsCtx.fill();
    }

    ncsCtx.globalCompositeOperation = 'source-over';
  }

  function applyOverlayStyles() {
    if (!overlayEl || !currentPlayer) return;

    const isNcs = settings.mode === 'ncs';
    overlayEl.classList.toggle('yt-pngtuber-hidden', !settings.visible);
    overlayEl.classList.toggle('yt-pngtuber-clickthrough', Boolean(settings.clickThrough));
    overlayEl.classList.toggle('yt-pngtuber-mode-ncs', isNcs);

    if (bounceWrapEl) {
      bounceWrapEl.style.display = isNcs ? 'none' : 'flex';
    }
    if (ncsCanvasEl) {
      ncsCanvasEl.style.display = isNcs ? 'block' : 'none';
    }

    if (imgEl) {
      imgEl.classList.toggle('yt-pngtuber-flipped', Boolean(settings.flipped));
    }

    const playerRect = currentPlayer.getBoundingClientRect();
    const playerW = playerRect.width || currentPlayer.clientWidth || 640;
    const playerH = playerRect.height || currentPlayer.clientHeight || 360;

    // Scale base size proportionally with player height so it stays huge in Theater & Fullscreen
    const dynamicBase = Math.max(BASE_SIZE_PX, playerH * 0.30);
    const scale = clamp(Number(settings.scale) || 100, MIN_SCALE, MAX_SCALE);
    const maxSize = Math.max(120, Math.min(playerW, playerH) * 0.98);
    const size = clamp(Math.round(dynamicBase * (scale / 100)), 48, maxSize);

    overlayEl.style.width = `${size}px`;
    overlayEl.style.height = `${size}px`;

    const maxLeft = Math.max(0, playerW - size);
    const maxTop = Math.max(0, playerH - size);

    const xRatio = clamp(Number.isFinite(settings.x) ? settings.x : DEFAULT_SETTINGS.x, 0, 1);
    const yRatio = clamp(Number.isFinite(settings.y) ? settings.y : DEFAULT_SETTINGS.y, 0, 1);

    const left = clamp(Math.round(xRatio * playerW), 0, maxLeft);
    const top = clamp(Math.round(yRatio * playerH), 0, maxTop);

    overlayEl.style.left = `${left}px`;
    overlayEl.style.top = `${top}px`;

    if (isNcs) {
      resizeNcsCanvas(size);
      // Draw an idle frame immediately if video is paused so the sphere is visible when switching modes
      if (!currentVideo || currentVideo.paused || currentVideo.ended) {
        renderNcsSphere(0.016, 0, 0, 0, 0, null);
      }
    } else {
      updateSpriteImage();
    }
  }

  function setupDragAndResize(overlay, resizeHandle) {
    const stopPlayerEvent = (e) => {
      if (settings.clickThrough) return;
      e.stopPropagation();
    };
    overlay.addEventListener('click', stopPlayerEvent);
    overlay.addEventListener('dblclick', stopPlayerEvent);
    overlay.addEventListener('mousedown', stopPlayerEvent);

    overlay.addEventListener('pointerdown', (e) => {
      if (settings.clickThrough) return;
      if (e.target === resizeHandle || e.button !== 0) return;

      e.preventDefault();
      e.stopPropagation();

      const player = currentPlayer;
      if (!player) return;

      isInteracting = true;
      overlay.classList.add('yt-pngtuber-dragging');
      overlay.setPointerCapture(e.pointerId);

      const startPointerX = e.clientX;
      const startPointerY = e.clientY;
      const startLeft = parseFloat(overlay.style.left) || 0;
      const startTop = parseFloat(overlay.style.top) || 0;

      const onMove = (moveEvt) => {
        const playerRect = player.getBoundingClientRect();
        const width = overlay.offsetWidth || BASE_SIZE_PX;
        const height = overlay.offsetHeight || BASE_SIZE_PX;

        const maxLeft = Math.max(0, playerRect.width - width);
        const maxTop = Math.max(0, playerRect.height - height);

        const nextLeft = clamp(startLeft + (moveEvt.clientX - startPointerX), 0, maxLeft);
        const nextTop = clamp(startTop + (moveEvt.clientY - startPointerY), 0, maxTop);

        overlay.style.left = `${Math.round(nextLeft)}px`;
        overlay.style.top = `${Math.round(nextTop)}px`;

        if (playerRect.width > 0 && playerRect.height > 0) {
          settings.x = clamp(nextLeft / playerRect.width, 0, 1);
          settings.y = clamp(nextTop / playerRect.height, 0, 1);
        }
      };

      const onUp = (upEvt) => {
        isInteracting = false;
        overlay.classList.remove('yt-pngtuber-dragging');
        try {
          overlay.releasePointerCapture(upEvt.pointerId);
        } catch (_) {}
        overlay.removeEventListener('pointermove', onMove);
        overlay.removeEventListener('pointerup', onUp);
        overlay.removeEventListener('pointercancel', onUp);

        saveSettings({ x: settings.x, y: settings.y });
      };

      overlay.addEventListener('pointermove', onMove);
      overlay.addEventListener('pointerup', onUp);
      overlay.addEventListener('pointercancel', onUp);
    });

    resizeHandle.addEventListener('pointerdown', (e) => {
      if (settings.clickThrough || e.button !== 0) return;

      e.preventDefault();
      e.stopPropagation();

      const player = currentPlayer;
      if (!player) return;

      isInteracting = true;
      overlay.classList.add('yt-pngtuber-resizing');
      resizeHandle.setPointerCapture(e.pointerId);

      const startPointerX = e.clientX;
      const startPointerY = e.clientY;
      const startSize = overlay.offsetWidth || BASE_SIZE_PX;

      const onMove = (moveEvt) => {
        const playerRect = player.getBoundingClientRect();
        const playerH = playerRect.height || player.clientHeight || 360;
        const dynamicBase = Math.max(BASE_SIZE_PX, playerH * 0.30);
        const delta = Math.max(moveEvt.clientX - startPointerX, moveEvt.clientY - startPointerY);
        const nextSize = startSize + delta;
        const nextScale = clamp(Math.round((nextSize / dynamicBase) * 100), MIN_SCALE, MAX_SCALE);
        settings.scale = nextScale;
        applyOverlayStyles();
      };

      const onUp = (upEvt) => {
        isInteracting = false;
        overlay.classList.remove('yt-pngtuber-resizing');
        try {
          resizeHandle.releasePointerCapture(upEvt.pointerId);
        } catch (_) {}
        resizeHandle.removeEventListener('pointermove', onMove);
        resizeHandle.removeEventListener('pointerup', onUp);
        resizeHandle.removeEventListener('pointercancel', onUp);

        saveSettings({ scale: settings.scale });
      };

      resizeHandle.addEventListener('pointermove', onMove);
      resizeHandle.addEventListener('pointerup', onUp);
      resizeHandle.addEventListener('pointercancel', onUp);
    });
  }

  function ensureOverlayMounted(player) {
    if (!player) return;

    const existing = player.querySelector(`#${OVERLAY_ID}`);
    if (existing && existing === overlayEl) {
      currentPlayer = player;
      applyOverlayStyles();
      return;
    }

    const stale = document.getElementById(OVERLAY_ID);
    if (stale && stale.parentElement !== player) {
      stale.remove();
    }

    currentPlayer = player;

    overlayEl = document.createElement('div');
    overlayEl.id = OVERLAY_ID;

    bounceWrapEl = document.createElement('div');
    bounceWrapEl.className = 'yt-pngtuber-bounce-wrap';

    imgEl = document.createElement('img');
    imgEl.className = 'yt-pngtuber-img';
    imgEl.alt = 'PNGTuber Character';
    imgEl.draggable = false;

    ncsCanvasEl = document.createElement('canvas');
    ncsCanvasEl.className = 'yt-pngtuber-ncs-canvas';
    ncsCtx = ncsCanvasEl.getContext('2d');

    const resizeHandle = document.createElement('div');
    resizeHandle.className = 'yt-pngtuber-resize-handle';
    resizeHandle.title = 'Drag to resize';

    bounceWrapEl.appendChild(imgEl);
    overlayEl.appendChild(bounceWrapEl);
    overlayEl.appendChild(ncsCanvasEl);
    overlayEl.appendChild(resizeHandle);

    player.appendChild(overlayEl);
    currentImgSrc = '';

    setupDragAndResize(overlayEl, resizeHandle);
    applyOverlayStyles();
    scheduleNextBlink();
    scheduleNextIdleAlt();

    if (resizeObserver) {
      resizeObserver.disconnect();
    }
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (!isInteracting) {
          applyOverlayStyles();
        }
      });
      resizeObserver.observe(player);
    }
  }

  function hookVideoAudio(video) {
    if (!video) return null;

    if (videoAudioMap.has(video)) {
      return videoAudioMap.get(video);
    }
    if (failedVideos.has(video)) {
      return null;
    }

    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;

      const ctx = new AudioCtx();
      const source = ctx.createMediaElementSource(video);

      // Always route original audio directly to destination so user hears normal playback
      source.connect(ctx.destination);

      // 1. Full-spectrum analyser for NCS 3D sphere + spectral drum/cymbal discrimination
      const fullAnalyser = ctx.createAnalyser();
      fullAnalyser.fftSize = 2048;
      fullAnalyser.smoothingTimeConstant = 0.62;
      source.connect(fullAnalyser);

      // 2. Vocal-range bandpass branch (280 Hz - 2800 Hz) for clean vocal RMS
      const highpass = ctx.createBiquadFilter();
      highpass.type = 'highpass';
      highpass.frequency.value = 280;
      highpass.Q.value = 0.85;

      const lowpass = ctx.createBiquadFilter();
      lowpass.type = 'lowpass';
      lowpass.frequency.value = 2800;
      lowpass.Q.value = 0.85;

      const vocalAnalyser = ctx.createAnalyser();
      vocalAnalyser.fftSize = 1024;
      vocalAnalyser.smoothingTimeConstant = 0.35;

      source.connect(highpass);
      highpass.connect(lowpass);
      lowpass.connect(vocalAnalyser);

      const vocalTimeData = new Float32Array(vocalAnalyser.fftSize);
      const fullFreqData = new Uint8Array(fullAnalyser.frequencyBinCount);

      const hook = {
        ctx,
        source,
        fullAnalyser,
        vocalAnalyser,
        vocalTimeData,
        fullFreqData
      };
      videoAudioMap.set(video, hook);
      return hook;
    } catch (err) {
      failedVideos.add(video);
      console.warn('[YouTube PNGTuber Overlay] Could not hook video audio:', err);
      return null;
    }
  }

  function resumeAudioContextIfNeeded(video) {
    const hook = settings.inputSource === 'mic'
      ? micHook
      : (video ? videoAudioMap.get(video) : null);
    if (hook && hook.ctx.state === 'suspended') {
      hook.ctx.resume().catch(() => {});
    }
  }

  function stopMicCapture() {
    micStartPromise = null;
    if (micHook) {
      try {
        if (micHook.stream) {
          micHook.stream.getTracks().forEach((t) => t.stop());
        }
        if (micHook.ctx && micHook.ctx.state !== 'closed') {
          micHook.ctx.close().catch(() => {});
        }
      } catch (_) {}
      micHook = null;
    }
    if (micStatus !== 'denied' && micStatus !== 'error') {
      micStatus = 'idle';
      micError = '';
    }
  }

  async function startMicCapture() {
    if (micHook) {
      micStatus = 'active';
      micError = '';
      if (micHook.ctx.state === 'suspended') {
        micHook.ctx.resume().catch(() => {});
      }
      return micHook;
    }
    if (micStartPromise) return micStartPromise;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      micStatus = 'error';
      micError = 'Microphone API unavailable on this page.';
      return null;
    }

    micStatus = 'requesting';
    micError = '';

    micStartPromise = (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
          },
          video: false
        });

        // User may have switched back to YouTube or hidden overlay while prompt was open
        if (settings.inputSource !== 'mic' || !settings.visible) {
          stream.getTracks().forEach((t) => t.stop());
          micStatus = 'idle';
          return null;
        }

        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        const ctx = new AudioCtx();
        const source = ctx.createMediaStreamSource(stream);

        // NOTE: Never connect mic source to ctx.destination to avoid echo/feedback!
        const gainNode = ctx.createGain();
        gainNode.gain.value = clamp((Number(settings.micGain) || 130) / 100, 0.25, 4.0);
        source.connect(gainNode);

        const fullAnalyser = ctx.createAnalyser();
        fullAnalyser.fftSize = 2048;
        fullAnalyser.smoothingTimeConstant = 0.62;
        gainNode.connect(fullAnalyser);

        const highpass = ctx.createBiquadFilter();
        highpass.type = 'highpass';
        highpass.frequency.value = 280;
        highpass.Q.value = 0.85;

        const lowpass = ctx.createBiquadFilter();
        lowpass.type = 'lowpass';
        lowpass.frequency.value = 2800;
        lowpass.Q.value = 0.85;

        const vocalAnalyser = ctx.createAnalyser();
        vocalAnalyser.fftSize = 1024;
        vocalAnalyser.smoothingTimeConstant = 0.35;

        gainNode.connect(highpass);
        highpass.connect(lowpass);
        lowpass.connect(vocalAnalyser);

        const vocalTimeData = new Float32Array(vocalAnalyser.fftSize);
        const fullFreqData = new Uint8Array(fullAnalyser.frequencyBinCount);

        micHook = {
          ctx,
          source,
          gainNode,
          stream,
          fullAnalyser,
          vocalAnalyser,
          vocalTimeData,
          fullFreqData
        };
        micStatus = 'active';
        micError = '';

        // If user revokes mic or unplugs device
        const track = stream.getAudioTracks()[0];
        if (track) {
          track.addEventListener('ended', () => {
            if (micHook && micHook.stream === stream) {
              stopMicCapture();
              stopAnalysisLoop();
            }
          });
        }

        return micHook;
      } catch (err) {
        const name = err && err.name ? err.name : '';
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
          micStatus = 'denied';
          micError = 'Mic permission denied. Allow microphone for youtube.com in your browser address bar.';
        } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
          micStatus = 'error';
          micError = 'No microphone detected.';
        } else {
          micStatus = 'error';
          micError = (err && err.message) || 'Could not access microphone.';
        }
        console.warn('[YouTube PNGTuber Overlay] Mic capture failed:', err);
        return null;
      } finally {
        micStartPromise = null;
      }
    })();

    return micStartPromise;
  }

  function updateMicGain() {
    if (micHook && micHook.gainNode) {
      micHook.gainNode.gain.value = clamp((Number(settings.micGain) || 130) / 100, 0.25, 4.0);
    }
  }

  function stopAnalysisLoop() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    currentLevel = 0;
    smoothedVocalLevel = 0;
    prevVocalRms = 0;
    setState('idle');
    if (settings.mode === 'ncs' && settings.visible) {
      ncsSpringScale = 1;
      ncsSpringVel = 0;
      renderNcsSphere(0.016, 0, 0, 0, 0, null);
    }
  }

  function freqToBin(freq, sampleRate, fftSize) {
    return clamp(Math.round((freq * fftSize) / sampleRate), 0, fftSize / 2 - 1);
  }

  function bandAverage(freqData, startBin, endBin) {
    if (endBin <= startBin) return 0;
    let sum = 0;
    for (let i = startBin; i <= endBin; i++) {
      sum += freqData[i];
    }
    return sum / (endBin - startBin + 1);
  }

  /**
   * Computes drum-resistant vocal energy (0-100) using:
   * 1. Bandpass vocal RMS (280-2800 Hz)
   * 2. Kick/sub-bass dominance rejection (35-170 Hz)
   * 3. Snare/cymbal high-frequency noise rejection (4800-11000 Hz)
   * 4. Spectral harmonicity / crest factor (voices have tonal peaks; snares/claps are flat broadband noise)
   * 5. Percussive transient spike rejection + asymmetric EMA attack smoothing
   */
  function analyzeAudio(hook) {
    const { ctx, fullAnalyser, vocalAnalyser, vocalTimeData, fullFreqData } = hook;
    const sampleRate = ctx.sampleRate || 48000;
    const fftSize = fullAnalyser.fftSize;

    fullAnalyser.getByteFrequencyData(fullFreqData);
    vocalAnalyser.getFloatTimeDomainData(vocalTimeData);

    // Bandpass vocal RMS
    let sumSq = 0;
    for (let i = 0; i < vocalTimeData.length; i++) {
      const s = vocalTimeData[i];
      sumSq += s * s;
    }
    const vocalRms = Math.sqrt(sumSq / vocalTimeData.length);

    // Frequency bands from full spectrum
    const subStart = freqToBin(35, sampleRate, fftSize);
    const subEnd = freqToBin(170, sampleRate, fftSize);
    const vocStart = freqToBin(260, sampleRate, fftSize);
    const vocEnd = freqToBin(2400, sampleRate, fftSize);
    const midEnd = freqToBin(4800, sampleRate, fftSize);
    const highEnd = freqToBin(11000, sampleRate, fftSize);

    const subBass = bandAverage(fullFreqData, subStart, subEnd);
    const highNoise = bandAverage(fullFreqData, midEnd, highEnd);

    // Vocal band mean + top-6 peak average for harmonicity / crest factor
    let vocSum = 0;
    let vocCount = 0;
    let top1 = 0, top2 = 0, top3 = 0, top4 = 0, top5 = 0, top6 = 0;
    for (let i = vocStart; i <= vocEnd; i++) {
      const val = fullFreqData[i];
      vocSum += val;
      vocCount++;
      if (val > top1) { top6 = top5; top5 = top4; top4 = top3; top3 = top2; top2 = top1; top1 = val; }
      else if (val > top2) { top6 = top5; top5 = top4; top4 = top3; top3 = top2; top2 = val; }
      else if (val > top3) { top6 = top5; top5 = top4; top4 = top3; top3 = val; }
      else if (val > top4) { top6 = top5; top5 = top4; top4 = val; }
      else if (val > top5) { top6 = top5; top5 = val; }
      else if (val > top6) { top6 = val; }
    }
    const vocalMean = vocCount > 0 ? vocSum / vocCount : 0;
    const vocalPeak = (top1 + top2 + top3 + top4 + top5 + top6) / 6;

    // 32-band normalized spectrum for NCS sphere
    const maxNcsBin = freqToBin(9000, sampleRate, fftSize);
    for (let b = 0; b < 32; b++) {
      const bStart = Math.floor((b / 32) * maxNcsBin);
      const bEnd = Math.max(bStart, Math.floor(((b + 1) / 32) * maxNcsBin));
      const rawNorm = bandAverage(fullFreqData, bStart, bEnd) / 255;
      ncsSpectrum32[b] += (rawNorm - ncsSpectrum32[b]) * 0.35;
    }

    const bassNorm = clamp(subBass / 210, 0, 1);
    const midNorm = clamp(vocalMean / 180, 0, 1);
    const highNorm = clamp(highNoise / 160, 0, 1);

    let vocalLevel;
    if (settings.strictVocal) {
      // 1. Kick/sub-bass rejection: if sub-bass dominates vocal band, heavily attenuate
      let bassWeight = 1;
      if (subBass > 35 && vocalMean < subBass * 0.78) {
        const ratio = vocalMean / (subBass + 1);
        bassWeight = clamp((ratio - 0.28) / 0.50, 0.06, 1);
      }

      // 2. Snare wire / hi-hat / cymbal rejection
      let highWeight = 1;
      if (highNoise > 22 && highNoise > vocalMean * 0.62) {
        const hiRatio = highNoise / (vocalMean + 1);
        highWeight = clamp(1 - (hiRatio - 0.62) * 1.45, 0.08, 1);
      }

      // 3. Harmonicity (crest factor): human speech has strong formant/harmonic peaks; drums/noise are flat
      const crest = vocalPeak / (vocalMean + 1);
      const tonalityWeight = clamp((crest - 1.35) / 0.65, 0.10, 1);

      // 4. Sharp percussive transient attack rejection
      let transientWeight = 1;
      if (vocalRms > prevVocalRms * 3.0 && vocalRms > 0.025 && crest < 1.85) {
        transientWeight = 0.28;
      }

      const rawVocal = clamp(vocalRms * 360, 0, 100);
      const weighted = rawVocal * bassWeight * highWeight * tonalityWeight * transientWeight;

      // Asymmetric EMA: ~50ms attack rejects single-frame drum spikes while staying snappy for speech
      const alpha = weighted > smoothedVocalLevel ? 0.24 : 0.34;
      smoothedVocalLevel += (weighted - smoothedVocalLevel) * alpha;
      vocalLevel = clamp(Math.round(smoothedVocalLevel), 0, 100);
    } else {
      vocalLevel = clamp(Math.round(vocalRms * 320), 0, 100);
      smoothedVocalLevel = vocalLevel;
    }

    prevVocalRms = vocalRms;

    return {
      vocalLevel,
      bassNorm,
      midNorm,
      highNorm
    };
  }

  function analysisTick(nowMs) {
    rafId = null;

    const isMic = settings.inputSource === 'mic';
    if (!settings.visible) {
      currentLevel = 0;
      setState('idle');
      return;
    }

    if (!isMic && (!currentVideo || currentVideo.paused || currentVideo.ended)) {
      currentLevel = 0;
      setState('idle');
      return;
    }

    const hook = isMic ? micHook : (currentVideo ? videoAudioMap.get(currentVideo) : null);
    if (!hook) {
      currentLevel = 0;
      setState('idle');
      return;
    }

    if (hook.ctx.state === 'suspended') {
      hook.ctx.resume().catch(() => {});
    }

    const dtSec = ncsLastFrameMs ? clamp((nowMs - ncsLastFrameMs) / 1000, 0.004, 0.05) : 0.016;
    ncsLastFrameMs = nowMs;

    const { vocalLevel, bassNorm, midNorm, highNorm } = analyzeAudio(hook);

    if (settings.mode === 'ncs') {
      const reactToVoice = (settings.ncsSource || 'voice') === 'voice';
      const drive = reactToVoice
        ? clamp(vocalLevel / 48, 0, 1.25)
        : clamp(bassNorm * 0.65 + midNorm * 0.45 + highNorm * 0.2, 0, 1.25);

      currentLevel = reactToVoice
        ? vocalLevel
        : clamp(Math.round((bassNorm * 0.5 + midNorm * 0.35 + highNorm * 0.15) * 100), 0, 100);

      renderNcsSphere(dtSec, drive, bassNorm, midNorm, highNorm, ncsSpectrum32);
    } else {
      currentLevel = vocalLevel;

      const talkThresh = clamp(Number(settings.talkThreshold) || 14, 1, 100);
      const loudThresh = clamp(Number(settings.loudThreshold) || 48, talkThresh, 100);
      const holdMs = clamp(Number(settings.holdMs) || 140, 40, 500);

      if (vocalLevel >= loudThresh) {
        lastLoudTime = nowMs;
        lastTalkTime = nowMs;
      } else if (vocalLevel >= talkThresh) {
        lastTalkTime = nowMs;
      }

      if (nowMs - lastLoudTime <= holdMs && (sprites.loud || vocalLevel >= loudThresh)) {
        setState('loud');
      } else if (nowMs - lastTalkTime <= holdMs) {
        setState('talking');
      } else {
        setState('idle');
      }
    }

    rafId = requestAnimationFrame(analysisTick);
  }

  function startAnalysisLoopIfPlaying() {
    if (!settings.visible) {
      stopAnalysisLoop();
      stopMicCapture();
      return;
    }

    if (settings.inputSource === 'mic') {
      startMicCapture().then((hook) => {
        if (!hook || !settings.visible || settings.inputSource !== 'mic') {
          stopAnalysisLoop();
          return;
        }
        if (hook.ctx.state === 'suspended') {
          hook.ctx.resume().catch(() => {});
        }
        if (rafId === null) {
          ncsLastFrameMs = performance.now();
          rafId = requestAnimationFrame(analysisTick);
        }
      });
      return;
    }

    // YouTube audio mode: ensure mic is released
    stopMicCapture();

    if (!currentVideo || currentVideo.paused || currentVideo.ended) {
      stopAnalysisLoop();
      return;
    }

    const hook = hookVideoAudio(currentVideo);
    if (!hook) {
      stopAnalysisLoop();
      return;
    }

    resumeAudioContextIfNeeded(currentVideo);

    if (rafId === null) {
      ncsLastFrameMs = performance.now();
      rafId = requestAnimationFrame(analysisTick);
    }
  }

  function bindVideoEvents(video) {
    if (!video || boundVideos.has(video)) return;
    boundVideos.add(video);

    const onPlay = () => {
      if (video === currentVideo) {
        startAnalysisLoopIfPlaying();
      }
    };

    const onPauseOrEnd = () => {
      if (video === currentVideo && settings.inputSource !== 'mic') {
        stopAnalysisLoop();
      }
    };

    video.addEventListener('play', onPlay);
    video.addEventListener('playing', onPlay);
    video.addEventListener('pause', onPauseOrEnd);
    video.addEventListener('ended', onPauseOrEnd);
  }

  function attachToPlayer() {
    const player = document.getElementById('movie_player');
    if (!player) {
      stopAnalysisLoop();
      return;
    }

    ensureOverlayMounted(player);

    const video = player.querySelector('video.html5-main-video') || player.querySelector('video');
    if (video) {
      currentVideo = video;
      bindVideoEvents(video);
    }
    if (settings.inputSource === 'mic' || (video && !video.paused && !video.ended)) {
      startAnalysisLoopIfPlaying();
    }
  }

  function scheduleAttach() {
    if (attachDebounceTimer) return;
    attachDebounceTimer = setTimeout(() => {
      attachDebounceTimer = null;
      attachToPlayer();
    }, 150);
  }

  function onUserGesture() {
    if (currentVideo) {
      resumeAudioContextIfNeeded(currentVideo);
    }
  }
  window.addEventListener('pointerdown', onUserGesture, { passive: true });
  window.addEventListener('keydown', onUserGesture, { passive: true });

  // Quick Toggle keyboard shortcut: Alt + Shift + P
  window.addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && (e.key === 'P' || e.key === 'p')) {
      const active = document.activeElement;
      if (
        active &&
        (active.tagName === 'INPUT' ||
          active.tagName === 'TEXTAREA' ||
          active.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      const nextVisible = !settings.visible;
      saveSettings({ visible: nextVisible });
      applyOverlayStyles();
      if (nextVisible) {
        scheduleNextBlink();
        scheduleNextIdleAlt();
        startAnalysisLoopIfPlaying();
      } else {
        clearBlinkTimers();
        clearIdleAltTimers();
        stopAnalysisLoop();
      }
    }
  });

  document.addEventListener('fullscreenchange', () => {
    setTimeout(() => applyOverlayStyles(), 60);
  });

  window.addEventListener('yt-navigate-finish', scheduleAttach);
  window.addEventListener('yt-page-data-updated', scheduleAttach);

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;

    if (changes.settings && changes.settings.newValue) {
      const prevVisible = settings.visible;
      const prevMode = settings.mode;
      const prevInput = settings.inputSource;
      settings = { ...DEFAULT_SETTINGS, ...changes.settings.newValue };
      ncsRgb = hexToRgb(settings.ncsColor);
      updateMicGain();
      applyOverlayStyles();

      if (!settings.visible) {
        clearBlinkTimers();
        clearIdleAltTimers();
        stopAnalysisLoop();
        stopMicCapture();
      } else if (
        !prevVisible ||
        prevMode !== settings.mode ||
        prevInput !== settings.inputSource
      ) {
        if (prevInput !== settings.inputSource && settings.inputSource === 'mic') {
          micStatus = 'idle';
          micError = '';
        }
        scheduleNextBlink();
        scheduleNextIdleAlt();
        startAnalysisLoopIfPlaying();
      }
    }

    if (changes.sprites && changes.sprites.newValue) {
      sprites = { ...DEFAULT_SPRITES, ...changes.sprites.newValue };
      currentImgSrc = '';
      updateSpriteImage();
      scheduleNextBlink();
      scheduleNextIdleAlt();
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return;

    if (msg.type === 'GET_LIVE_STATUS') {
      const isMic = settings.inputSource === 'mic';
      sendResponse({
        mode: settings.mode,
        inputSource: settings.inputSource,
        micStatus,
        micError,
        level: currentLevel,
        state: currentState,
        attached: isMic
          ? Boolean(micHook)
          : Boolean(currentVideo && videoAudioMap.has(currentVideo)),
        playing: isMic
          ? Boolean(micHook)
          : Boolean(currentVideo && !currentVideo.paused && !currentVideo.ended),
        visible: settings.visible
      });
      return;
    }

    if (msg.type === 'RETRY_MIC') {
      micStatus = 'idle';
      micError = '';
      if (settings.inputSource === 'mic' && settings.visible) {
        startAnalysisLoopIfPlaying();
      }
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'RESET_LAYOUT') {
      saveSettings({
        x: DEFAULT_SETTINGS.x,
        y: DEFAULT_SETTINGS.y,
        scale: DEFAULT_SETTINGS.scale,
        flipped: DEFAULT_SETTINGS.flipped
      });
      applyOverlayStyles();
      sendResponse({ ok: true });
    }
  });

  const observer = new MutationObserver(() => {
    const player = document.getElementById('movie_player');
    if (player && (!overlayEl || overlayEl.parentElement !== player)) {
      scheduleAttach();
    } else if (player && !currentVideo) {
      scheduleAttach();
    }
  });

  async function init() {
    await loadStorage();
    attachToPlayer();
    if (document.body) {
      observer.observe(document.body, { childList: true, subtree: true });
    }
  }

  init();
})();
