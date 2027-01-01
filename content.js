(() => {
  'use strict';

  const OVERLAY_ID = 'yt-pngtuber-overlay';
  const BASE_SIZE_PX = 180;
  const MIN_SCALE = 35;
  const MAX_SCALE = 260;

  const DEFAULT_SETTINGS = {
    visible: true,
    talkThreshold: 14,
    loudThreshold: 48,
    holdMs: 140,
    scale: 100,
    flipped: false,
    bounce: true,
    clickThrough: false,
    x: 0.78,
    y: 0.56
  };

  const DEFAULT_SPRITES = {
    idle: null,
    talking: null,
    loud: null,
    idleBlink: null,
    talkingBlink: null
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
  let resizeObserver = null;

  // Audio analysis & state machine state
  let rafId = null;
  let currentState = 'idle'; // 'idle' | 'talking' | 'loud'
  let currentLevel = 0;
  let lastTalkTime = 0;
  let lastLoudTime = 0;
  let currentImgSrc = '';

  // Blinking state
  let isBlinking = false;
  let blinkScheduleTimer = null;
  let blinkEndTimer = null;

  // Drag / resize interaction state
  let isInteracting = false;
  let attachDebounceTimer = null;

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  function loadStorage() {
    return new Promise((resolve) => {
      chrome.storage.local.get(['settings', 'sprites'], (res) => {
        if (res && res.settings) {
          settings = { ...DEFAULT_SETTINGS, ...res.settings };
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
    if (blinking && sprites.idleBlink) {
      return sprites.idleBlink;
    }
    return idleSrc;
  }

  function updateSpriteImage() {
    if (!imgEl) return;
    const nextSrc = getSpriteForState(currentState, isBlinking);
    if (nextSrc !== currentImgSrc) {
      currentImgSrc = nextSrc;
      imgEl.src = nextSrc;
    }
  }

  function triggerBounce(isLoud) {
    if (!bounceWrapEl || !settings.bounce) return;
    bounceWrapEl.classList.remove('yt-pngtuber-bounce', 'yt-pngtuber-bounce-loud');
    // Force reflow so repeated bounces restart smoothly
    void bounceWrapEl.offsetWidth;
    bounceWrapEl.classList.add(isLoud ? 'yt-pngtuber-bounce-loud' : 'yt-pngtuber-bounce');
  }

  function setState(nextState) {
    if (nextState === currentState) return;
    const prevState = currentState;
    currentState = nextState;

    if (prevState === 'idle' && (nextState === 'talking' || nextState === 'loud')) {
      triggerBounce(nextState === 'loud');
    } else if (prevState === 'talking' && nextState === 'loud') {
      triggerBounce(true);
    }

    updateSpriteImage();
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
    if (!settings.visible) return;
    if (!sprites.idleBlink && !sprites.talkingBlink) return;

    const delayMs = 3000 + Math.random() * 3000; // 3-6 seconds
    blinkScheduleTimer = setTimeout(() => {
      blinkScheduleTimer = null;
      if (!settings.visible) return;

      const canBlink =
        (currentState === 'idle' && Boolean(sprites.idleBlink)) ||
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

  function applyOverlayStyles() {
    if (!overlayEl || !currentPlayer) return;

    overlayEl.classList.toggle('yt-pngtuber-hidden', !settings.visible);
    overlayEl.classList.toggle('yt-pngtuber-clickthrough', Boolean(settings.clickThrough));

    if (imgEl) {
      imgEl.classList.toggle('yt-pngtuber-flipped', Boolean(settings.flipped));
    }

    const playerRect = currentPlayer.getBoundingClientRect();
    const playerW = playerRect.width || currentPlayer.clientWidth || 640;
    const playerH = playerRect.height || currentPlayer.clientHeight || 360;

    const scale = clamp(Number(settings.scale) || 100, MIN_SCALE, MAX_SCALE);
    const size = clamp(Math.round(BASE_SIZE_PX * (scale / 100)), 48, Math.max(80, Math.min(playerW, playerH) * 0.9));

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

    updateSpriteImage();
  }

  function setupDragAndResize(overlay, resizeHandle) {
    // Prevent clicks on the character from pausing/toggling fullscreen on YouTube
    const stopPlayerEvent = (e) => {
      if (settings.clickThrough) return;
      e.stopPropagation();
    };
    overlay.addEventListener('click', stopPlayerEvent);
    overlay.addEventListener('dblclick', stopPlayerEvent);
    overlay.addEventListener('mousedown', stopPlayerEvent);

    // Drag to reposition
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

    // Corner handle drag to resize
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
        const delta = Math.max(moveEvt.clientX - startPointerX, moveEvt.clientY - startPointerY);
        const nextSize = startSize + delta;
        const nextScale = clamp(Math.round((nextSize / BASE_SIZE_PX) * 100), MIN_SCALE, MAX_SCALE);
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

    // Clean up any stale overlay elsewhere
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

    const resizeHandle = document.createElement('div');
    resizeHandle.className = 'yt-pngtuber-resize-handle';
    resizeHandle.title = 'Drag to resize';

    bounceWrapEl.appendChild(imgEl);
    overlayEl.appendChild(bounceWrapEl);
    overlayEl.appendChild(resizeHandle);

    player.appendChild(overlayEl);
    currentImgSrc = '';

    setupDragAndResize(overlayEl, resizeHandle);
    applyOverlayStyles();
    scheduleNextBlink();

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

      // Vocal-range bandpass branch (300 Hz - 3000 Hz) for analysis only
      const highpass = ctx.createBiquadFilter();
      highpass.type = 'highpass';
      highpass.frequency.value = 300;
      highpass.Q.value = 0.707;

      const lowpass = ctx.createBiquadFilter();
      lowpass.type = 'lowpass';
      lowpass.frequency.value = 3000;
      lowpass.Q.value = 0.707;

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.4;

      source.connect(highpass);
      highpass.connect(lowpass);
      lowpass.connect(analyser);

      const dataArray = new Float32Array(analyser.fftSize);
      const hook = { ctx, source, highpass, lowpass, analyser, dataArray };
      videoAudioMap.set(video, hook);
      return hook;
    } catch (err) {
      // CORS, ad/DRM, or already connected media element
      failedVideos.add(video);
      console.warn('[YouTube PNGTuber Overlay] Could not hook video audio:', err);
      return null;
    }
  }

  function resumeAudioContextIfNeeded(video) {
    const hook = video ? videoAudioMap.get(video) : null;
    if (hook && hook.ctx.state === 'suspended') {
      hook.ctx.resume().catch(() => {});
    }
  }

  function stopAnalysisLoop() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    currentLevel = 0;
    setState('idle');
  }

  function computeVocalLevel(hook) {
    const { analyser, dataArray } = hook;
    analyser.getFloatTimeDomainData(dataArray);

    let sumSq = 0;
    for (let i = 0; i < dataArray.length; i++) {
      const sample = dataArray[i];
      sumSq += sample * sample;
    }
    const rms = Math.sqrt(sumSq / dataArray.length);
    // Scale RMS to an intuitive 0-100 vocal energy range
    return clamp(Math.round(rms * 320), 0, 100);
  }

  function analysisTick() {
    rafId = null;

    if (!settings.visible || !currentVideo || currentVideo.paused || currentVideo.ended) {
      currentLevel = 0;
      setState('idle');
      return;
    }

    const hook = videoAudioMap.get(currentVideo);
    if (!hook) {
      currentLevel = 0;
      setState('idle');
      return;
    }

    if (hook.ctx.state === 'suspended') {
      hook.ctx.resume().catch(() => {});
    }

    const level = computeVocalLevel(hook);
    currentLevel = level;

    const now = performance.now();
    const talkThresh = clamp(Number(settings.talkThreshold) || 14, 1, 100);
    const loudThresh = clamp(Number(settings.loudThreshold) || 48, talkThresh, 100);
    const holdMs = clamp(Number(settings.holdMs) || 140, 40, 500);

    if (level >= loudThresh) {
      lastLoudTime = now;
      lastTalkTime = now;
    } else if (level >= talkThresh) {
      lastTalkTime = now;
    }

    if (now - lastLoudTime <= holdMs && (sprites.loud || level >= loudThresh)) {
      setState('loud');
    } else if (now - lastTalkTime <= holdMs) {
      setState('talking');
    } else {
      setState('idle');
    }

    rafId = requestAnimationFrame(analysisTick);
  }

  function startAnalysisLoopIfPlaying() {
    if (!settings.visible || !currentVideo) {
      stopAnalysisLoop();
      return;
    }
    if (currentVideo.paused || currentVideo.ended) {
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
      if (video === currentVideo) {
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
      if (!video.paused && !video.ended) {
        startAnalysisLoopIfPlaying();
      }
    }
  }

  function scheduleAttach() {
    if (attachDebounceTimer) return;
    attachDebounceTimer = setTimeout(() => {
      attachDebounceTimer = null;
      attachToPlayer();
    }, 150);
  }

  // Resume AudioContext on first user interaction in the tab if browser suspended it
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
        startAnalysisLoopIfPlaying();
      } else {
        clearBlinkTimers();
        stopAnalysisLoop();
      }
    }
  });

  // React to fullscreen changes
  document.addEventListener('fullscreenchange', () => {
    setTimeout(() => applyOverlayStyles(), 60);
  });

  // React to YouTube SPA navigation events
  window.addEventListener('yt-navigate-finish', scheduleAttach);
  window.addEventListener('yt-page-data-updated', scheduleAttach);

  // React to storage updates from the extension popup
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;

    if (changes.settings && changes.settings.newValue) {
      const prevVisible = settings.visible;
      settings = { ...DEFAULT_SETTINGS, ...changes.settings.newValue };
      applyOverlayStyles();

      if (settings.visible && !prevVisible) {
        scheduleNextBlink();
        startAnalysisLoopIfPlaying();
      } else if (!settings.visible && prevVisible) {
        clearBlinkTimers();
        stopAnalysisLoop();
      }
    }

    if (changes.sprites && changes.sprites.newValue) {
      sprites = { ...DEFAULT_SPRITES, ...changes.sprites.newValue };
      currentImgSrc = '';
      updateSpriteImage();
      scheduleNextBlink();
    }
  });

  // Respond to popup queries (live audio level, state, reset position)
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return;

    if (msg.type === 'GET_LIVE_STATUS') {
      sendResponse({
        level: currentLevel,
        state: currentState,
        attached: Boolean(currentVideo && videoAudioMap.has(currentVideo)),
        playing: Boolean(currentVideo && !currentVideo.paused && !currentVideo.ended),
        visible: settings.visible
      });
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

  // MutationObserver to catch player mount/re-mount on SPA transitions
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
