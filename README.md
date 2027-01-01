# YouTube PNGTuber Overlay

A Manifest V3 browser extension for **Opera GX** (and Chromium-based browsers) that renders a reactive PNGTuber-style character overlay directly inside the YouTube video player (`#movie_player`).

When a video plays, the extension analyzes the video's audio in real time—filtered to human vocal frequencies (300 Hz – 3000 Hz)—and swaps your character's sprites across states (`Idle`, `Talking`, `Loud / Shout`, `Idle Blink`, `Talking Blink`) with a classic PNGTuber bounce effect.

## Features

- **YouTube Audio or Live Microphone Input:** Switch anytime between analyzing the YouTube video's audio or your own **Microphone** (with a **Mic Gain / Boost** slider, echo/noise suppression, zero mic loopback, and continuous reactivity even when the YouTube video is paused).
- **Drum-Resistant Vocal Detection (Web Audio API):** Hooks into YouTube's `<video>` element while keeping original audio playback untouched. Uses a 280–2800 Hz vocal bandpass filter combined with full-spectrum FFT kick/sub-bass rejection, snare/hi-hat high-frequency noise rejection, harmonic crest-factor filtering, and percussive transient suppression (toggleable via **Reject Drums**) alongside Talk Threshold, Loud Threshold, and Anti-Flicker Hold sliders.
- **Two Switchable Overlay Modes (`PNGTuber` / `NCS Sphere`):** Switch instantly in the popup between your custom PNGTuber character and an **NCS-style 3D glowing particle wave sphere** with damped spring-physics bounce (**Bounce Intensity** adjuster), Voice / All Audio mode, Fresnel rim glow, custom glow color picker, wave reactivity, and rotation speed controls.
- **Custom Action Sprites:** Upload PNG, GIF, or WebP images in the popup for **Idle**, **Talking**, **Loud / Shout**, **Idle Blink**, and **Talking Blink**, with live thumbnails and per-slot Reset/Clear controls.
- **In-Player Overlay & Fullscreen Support:** Mounted directly inside `#movie_player` so your character stays visible in Normal, Theater, and Fullscreen modes.
- **Drag, Resize, Flip & Click-Through:** Drag anywhere inside the player, resize via the hover corner handle or Scale slider, mirror horizontally (`scaleX(-1)`), toggle bounce animation, or enable Click-Through once positioned.
- **Quick Toggle:** Press `Alt + Shift + P` (or use the popup switch) to show/hide the overlay at any time.
- **YouTube SPA Safe & Lightweight:** Handles YouTube SPA navigation cleanly without duplicate `createMediaElementSource` errors, and pauses `requestAnimationFrame` analysis whenever the video is paused or the overlay is hidden.

## Installation (Opera GX / Chrome / Edge / Brave)

1. Go to the [Releases](https://github.com/AdysonReales/PNGTuber-Overlay/releases) page on GitHub and download `yt-pngtuber-overlay.zip`.
2. Extract the `.zip` into a permanent folder on your computer.
3. Open Opera GX and navigate to `opera://extensions` (or `chrome://extensions` in Chrome/Brave/Edge).
4. Enable **Developer mode** (top-right toggle).
5. Click **Load unpacked** and select the extracted folder.
6. Open any YouTube video, click the extension icon to upload your action images and tune the sensitivity, then drag/resize the character on the video player.

## File Structure

```text
.
├── .github/
│   └── workflows/
│       └── release.yml        # Auto-builds downloadable .zip on GitHub push/tag
├── manifest.json              # Manifest V3 config
├── content.js                 # Audio hook, state machine, overlay DOM, drag/resize
├── style.css                  # Overlay positioning, bounce keyframes, hover resize handle
├── popup.html                 # Extension popup UI (sliders, toggles, image slots)
├── popup.js                   # Saves settings & custom sprites to storage
├── popup.css                  # Dark/clean UI styling (Opera GX friendly)
├── assets/
│   ├── icon16.png
│   ├── icon48.png
│   ├── icon128.png
│   ├── default-idle.png
│   └── default-talk.png
└── README.md
```
