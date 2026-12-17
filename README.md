# Tape Recorder

A tiny, installable tape recorder for practice: **three tapes, ten minutes each, stored on your device**. No accounts, no uploads, no build step.

![Tape Recorder](docs/screenshot.png)

## What it does

- **Three tracks** (A, B, C). Each holds one recording, up to **10:00**.
- **Record / overwrite.** Press **REC** on the selected track to start; press **STOP** (the same key) to finish. Recording starts over any existing take on that track. It stops by itself at 10:00.
- **Playback.** **PLAY / PAUSE**, with a draggable seek slider that also works with the keyboard (arrows = 1 s, Page Up/Down = 10 s, Home/End).
- **Saved locally.** Recordings and the selected track are kept in `localStorage`, so they survive reloads and browser restarts.
- **Installable PWA.** Add it to your phone's home screen; the app shell is cached and keeps working offline.
- **Deliberately minimal.** The only controls are the three track keys, REC, PLAY and the seek slider. No delete, share, settings or account buttons.

## Run locally

Microphone access needs a secure context: `http://localhost` counts, plain HTTP on a LAN address does not.

```bash
python3 -m http.server 4173
# open http://localhost:4173
```

Any static file server works — there is nothing to build or install.

## Deploy for free

This is a plain static site with relative URLs, so it works at a domain root or under a subpath such as a GitHub Pages project site. Every free host below serves HTTPS, which the microphone requires.

- **GitHub Pages:** push this folder to a repository named `tape-recorder`, then go to **Settings → Pages → Deploy from a branch → `main` → `/ (root)`**. The app will be at `https://<your-username>.github.io/tape-recorder/`.
- **Cloudflare Pages / Netlify / Vercel:** import the repository, leave the build command empty, and use `.` (the repository root) as the output/public directory.
- **Cloudflare Pages direct upload:** drag the folder into the dashboard if you do not want to connect a Git repository.

## Save it to your phone

- **Android (Chrome):** open the URL, then menu **→ Install app / Add to Home screen**.
- **iPhone / iPad (Safari):** open the URL, tap **Share → Add to Home Screen**, then launch it from the icon.

After the first visit the app shell is cached, so it opens and records without a connection. Recordings live in the browser storage of that device and site.

## How it works

### Tapes and overwriting

- Track keys A/B/C select a cassette. The small dot on each key turns red once that track has a recording.
- Pressing **REC** on a recorded track immediately starts a new take. The old take is only replaced when the new one finishes saving.
- The new take is rejected, and the previous take is left untouched, if:
  - microphone access is denied or unavailable,
  - you stop in under 0.5 seconds (nothing useful was captured), or
  - the browser's storage quota is full.
- While recording, the slider becomes a read-only progress bar toward 10:00 and the REC key reads **STOP**. Track keys and PLAY are locked until you stop.
- When playback reaches the end, the tape rewinds to 0:00 and returns to **READY**.

### Where recordings are stored

Everything stays in this browser on this device; nothing is uploaded anywhere.

`localStorage` keys:

| Key | Contents |
| --- | --- |
| `tapeRecorder.v1.track.0` … `.track.2` | JSON `{ version, mime, durationMs, createdAt, data }` where `data` is base64 audio |
| `tapeRecorder.v1.selected` | Last selected track (`0`, `1` or `2`) |

Recordings are encoded at **16 kbps mono** in whichever format the browser supports best: WebM/Opus in Chrome and Edge, Ogg/Opus or WebM/Opus in Firefox, and MP4/AAC in Safari. That keeps three full 10-minute tapes inside the usual ~5 MB `localStorage` budget. It is a practice-grade trade-off, not hi-fi.

Storage is per browser profile and per origin: clearing site data deletes the tapes, private/incognito windows may not keep them, and they do not sync between devices or browsers. Use the same browser and the same URL each time.

### Offline behaviour

`sw.js` precaches the app shell (`index.html`, CSS, JS, manifest and icons). Page navigations try the network first and fall back to the cached shell; static assets are served cache-first. When you change any shell file, bump `CACHE_VERSION` in `sw.js` so installed copies refresh.

## Browser support

Needs `getUserMedia` and `MediaRecorder` over HTTPS (or localhost): current Chrome, Edge, Firefox and Safari, including mobile Safari and Chrome on Android. Browsers record whichever container/codec they support from WebM/Opus, Ogg/Opus or MP4. Home-screen install support varies by browser: Chromium browsers on Android/desktop and Safari on iOS have the smoothest experience.

## Project structure

```text
.
├── index.html              # markup, cassette SVG, transport keys
├── styles.css              # cassette-recorder UI, responsive + reduced-motion styles
├── app.js                  # state machine, MediaRecorder, playback, localStorage
├── manifest.webmanifest    # PWA metadata (relative URLs, maskable icon)
├── sw.js                   # offline app-shell cache
├── icons/
│   ├── favicon.svg
│   ├── icon.svg            # source artwork for the PNG icons
│   ├── icon-192.png
│   ├── icon-512.png
│   ├── icon-maskable-512.png
│   └── apple-touch-icon.png
├── docs/screenshot.png
├── LICENSE
└── README.md
```

## License

[MIT](LICENSE)
