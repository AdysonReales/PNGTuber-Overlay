(() => {
  'use strict';

  const MAX_FILE_BYTES = 2.5 * 1024 * 1024; // 2.5 MB per sprite to stay within chrome.storage.local quota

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

  const SPRITE_SLOTS = [
    {
      key: 'idle',
      label: 'Idle',
      required: true,
      desc: 'Shown when below talk threshold',
      fallback: chrome.runtime.getURL('assets/default-idle.png')
    },
    {
      key: 'talking',
      label: 'Talking',
      required: true,
      desc: 'Shown when speaking',
      fallback: chrome.runtime.getURL('assets/default-talk.png')
    },
    {
      key: 'loud',
      label: 'Loud / Shout',
      required: false,
      desc: 'Shown above loud threshold',
      fallback: null
    },
    {
      key: 'idleBlink',
      label: 'Idle Blink',
      required: false,
      desc: 'Flashes ~120ms every 3–6s while idle',
      fallback: null
    },
    {
      key: 'talkingBlink',
      label: 'Talking Blink',
      required: false,
      desc: 'Flashes ~120ms while talking',
      fallback: null
    }
  ];

  let settings = { ...DEFAULT_SETTINGS };
  let sprites = { ...DEFAULT_SPRITES };
  let toastTimer = null;
  let pollTimer = null;

  // DOM references
  const toggleVisible = document.getElementById('toggle-visible');
  const rangeTalk = document.getElementById('range-talk');
  const rangeLoud = document.getElementById('range-loud');
  const rangeHold = document.getElementById('range-hold');
  const rangeScale = document.getElementById('range-scale');

  const valTalk = document.getElementById('val-talk');
  const valLoud = document.getElementById('val-loud');
  const valHold = document.getElementById('val-hold');
  const valScale = document.getElementById('val-scale');

  const toggleBounce = document.getElementById('toggle-bounce');
  const toggleFlip = document.getElementById('toggle-flip');
  const toggleClickthrough = document.getElementById('toggle-clickthrough');
  const btnResetLayout = document.getElementById('btn-reset-layout');

  const meterFill = document.getElementById('meter-fill');
  const markerTalk = document.getElementById('marker-talk');
  const markerLoud = document.getElementById('marker-loud');
  const liveStateBadge = document.getElementById('live-state-badge');
  const meterHint = document.getElementById('meter-hint');
  const spriteList = document.getElementById('sprite-list');
  const toastEl = document.getElementById('toast');

  function showToast(message) {
    toastEl.textContent = message;
    toastEl.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.classList.remove('show');
    }, 2200);
  }

  function saveSettings(partial) {
    settings = { ...settings, ...partial };
    chrome.storage.local.set({ settings }, () => {
      if (chrome.runtime.lastError) {
        showToast('Could not save settings: ' + chrome.runtime.lastError.message);
      }
    });
  }

  function saveSprites(nextSprites, feedbackMsg) {
    sprites = { ...nextSprites };
    chrome.storage.local.set({ sprites }, () => {
      if (chrome.runtime.lastError) {
        showToast('Storage quota exceeded. Try a smaller image file.');
        loadState();
        return;
      }
      renderSpriteSlots();
      if (feedbackMsg) showToast(feedbackMsg);
    });
  }

  function updateMeterMarkers() {
    markerTalk.style.left = `${settings.talkThreshold}%`;
    markerLoud.style.left = `${settings.loudThreshold}%`;
  }

  function syncControlsFromState() {
    toggleVisible.checked = Boolean(settings.visible);

    rangeTalk.value = settings.talkThreshold;
    valTalk.textContent = settings.talkThreshold;

    rangeLoud.value = settings.loudThreshold;
    valLoud.textContent = settings.loudThreshold;

    rangeHold.value = settings.holdMs;
    valHold.textContent = `${settings.holdMs} ms`;

    rangeScale.value = settings.scale;
    valScale.textContent = `${settings.scale}%`;

    toggleBounce.checked = Boolean(settings.bounce);
    toggleFlip.checked = Boolean(settings.flipped);
    toggleClickthrough.checked = Boolean(settings.clickThrough);

    updateMeterMarkers();
  }

  function handleFileUpload(slot, file) {
    if (!file) return;

    const allowed = ['image/png', 'image/gif', 'image/webp'];
    if (!allowed.includes(file.type)) {
      showToast('Please select a PNG, GIF, or WebP image.');
      return;
    }

    if (file.size > MAX_FILE_BYTES) {
      showToast('Image is too large (max 2.5 MB per slot).');
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result;
      if (typeof dataUrl !== 'string') return;
      saveSprites(
        { ...sprites, [slot.key]: dataUrl },
        `Updated ${slot.label} sprite`
      );
    };
    reader.onerror = () => {
      showToast('Failed to read image file.');
    };
    reader.readAsDataURL(file);
  }

  function renderSpriteSlots() {
    spriteList.innerHTML = '';

    for (const slot of SPRITE_SLOTS) {
      const customData = sprites[slot.key];
      const previewSrc = customData || slot.fallback;

      const row = document.createElement('div');
      row.className = 'sprite-slot';

      const thumb = document.createElement('div');
      thumb.className = 'sprite-thumb';
      if (previewSrc) {
        const img = document.createElement('img');
        img.src = previewSrc;
        img.alt = slot.label;
        thumb.appendChild(img);
      } else {
        const empty = document.createElement('span');
        empty.className = 'sprite-thumb-empty';
        empty.textContent = 'None';
        thumb.appendChild(empty);
      }

      const info = document.createElement('div');
      info.className = 'sprite-info';

      const nameRow = document.createElement('div');
      nameRow.className = 'sprite-name';
      nameRow.textContent = slot.label;

      const tag = document.createElement('span');
      tag.className = customData ? 'sprite-tag custom' : 'sprite-tag';
      tag.textContent = customData ? 'Custom' : (slot.required ? 'Default' : 'Optional');
      nameRow.appendChild(tag);

      const desc = document.createElement('div');
      desc.className = 'sprite-desc';
      desc.textContent = slot.desc;

      info.appendChild(nameRow);
      info.appendChild(desc);

      const actions = document.createElement('div');
      actions.className = 'sprite-actions';

      const fileInput = document.createElement('input');
      fileInput.type = 'file';
      fileInput.accept = 'image/png,image/gif,image/webp';
      fileInput.hidden = true;
      fileInput.addEventListener('change', (e) => {
        const file = e.target.files && e.target.files[0];
        handleFileUpload(slot, file);
        fileInput.value = '';
      });

      const uploadBtn = document.createElement('button');
      uploadBtn.type = 'button';
      uploadBtn.className = 'btn-upload';
      uploadBtn.textContent = 'Upload';
      uploadBtn.addEventListener('click', () => fileInput.click());

      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'btn-clear';
      clearBtn.textContent = slot.required ? 'Reset' : 'Clear';
      clearBtn.disabled = !customData;
      clearBtn.addEventListener('click', () => {
        saveSprites(
          { ...sprites, [slot.key]: null },
          slot.required ? `Reset ${slot.label} to default` : `Cleared ${slot.label} sprite`
        );
      });

      actions.appendChild(fileInput);
      actions.appendChild(uploadBtn);
      actions.appendChild(clearBtn);

      row.appendChild(thumb);
      row.appendChild(info);
      row.appendChild(actions);

      spriteList.appendChild(row);
    }
  }

  function bindControlEvents() {
    toggleVisible.addEventListener('change', () => {
      saveSettings({ visible: toggleVisible.checked });
    });

    rangeTalk.addEventListener('input', () => {
      const talkVal = Number(rangeTalk.value);
      valTalk.textContent = talkVal;
      const updates = { talkThreshold: talkVal };
      if (talkVal > settings.loudThreshold) {
        updates.loudThreshold = talkVal;
        rangeLoud.value = talkVal;
        valLoud.textContent = talkVal;
      }
      saveSettings(updates);
      updateMeterMarkers();
    });

    rangeLoud.addEventListener('input', () => {
      const loudVal = Number(rangeLoud.value);
      valLoud.textContent = loudVal;
      const updates = { loudThreshold: loudVal };
      if (loudVal < settings.talkThreshold) {
        updates.talkThreshold = loudVal;
        rangeTalk.value = loudVal;
        valTalk.textContent = loudVal;
      }
      saveSettings(updates);
      updateMeterMarkers();
    });

    rangeHold.addEventListener('input', () => {
      const holdVal = Number(rangeHold.value);
      valHold.textContent = `${holdVal} ms`;
      saveSettings({ holdMs: holdVal });
    });

    rangeScale.addEventListener('input', () => {
      const scaleVal = Number(rangeScale.value);
      valScale.textContent = `${scaleVal}%`;
      saveSettings({ scale: scaleVal });
    });

    toggleBounce.addEventListener('change', () => {
      saveSettings({ bounce: toggleBounce.checked });
    });

    toggleFlip.addEventListener('change', () => {
      saveSettings({ flipped: toggleFlip.checked });
    });

    toggleClickthrough.addEventListener('change', () => {
      saveSettings({ clickThrough: toggleClickthrough.checked });
    });

    btnResetLayout.addEventListener('click', () => {
      const resetPatch = {
        x: DEFAULT_SETTINGS.x,
        y: DEFAULT_SETTINGS.y,
        scale: DEFAULT_SETTINGS.scale,
        flipped: DEFAULT_SETTINGS.flipped
      };
      saveSettings(resetPatch);
      syncControlsFromState();
      showToast('Overlay position & scale reset');
    });
  }

  function updateLiveMeterUI(status) {
    if (!status) {
      meterFill.style.width = '0%';
      liveStateBadge.textContent = 'INACTIVE';
      liveStateBadge.className = 'state-badge state-idle';
      meterHint.textContent = 'Open a YouTube video tab to tune live vocal detection.';
      return;
    }

    const level = Math.max(0, Math.min(100, Number(status.level) || 0));
    meterFill.style.width = `${level}%`;

    const state = status.state || 'idle';
    liveStateBadge.textContent = state.toUpperCase();
    liveStateBadge.className = `state-badge state-${state}`;

    if (!status.visible) {
      meterHint.textContent = 'Overlay is hidden. Toggle on to resume analysis.';
    } else if (!status.playing) {
      meterHint.textContent = 'Video is paused — analysis pauses automatically to save CPU.';
    } else if (!status.attached) {
      meterHint.textContent = 'Waiting for YouTube audio stream...';
    } else {
      meterHint.textContent = `Live vocal level: ${level} / 100`;
    }
  }

  function startLivePolling() {
    const poll = () => {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const tab = tabs && tabs[0];
        if (!tab || !tab.id || !tab.url || !tab.url.includes('youtube.com')) {
          updateLiveMeterUI(null);
          return;
        }
        chrome.tabs.sendMessage(tab.id, { type: 'GET_LIVE_STATUS' }, (resp) => {
          if (chrome.runtime.lastError || !resp) {
            updateLiveMeterUI(null);
            return;
          }
          updateLiveMeterUI(resp);
        });
      });
    };

    poll();
    pollTimer = setInterval(poll, 120);
  }

  function loadState() {
    chrome.storage.local.get(['settings', 'sprites'], (res) => {
      if (res && res.settings) {
        settings = { ...DEFAULT_SETTINGS, ...res.settings };
      }
      if (res && res.sprites) {
        sprites = { ...DEFAULT_SPRITES, ...res.sprites };
      }
      syncControlsFromState();
      renderSpriteSlots();
    });
  }

  // Keep popup in sync if user drags/resizes or toggles with Alt+Shift+P while popup is open
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    if (changes.settings && changes.settings.newValue) {
      settings = { ...DEFAULT_SETTINGS, ...changes.settings.newValue };
      syncControlsFromState();
    }
  });

  window.addEventListener('unload', () => {
    if (pollTimer) clearInterval(pollTimer);
  });

  bindControlEvents();
  loadState();
  startLivePolling();
})();
