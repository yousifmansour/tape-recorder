/* --------------------------------------------------------------------------
   Tape Recorder
   One track. Ten minutes. Stored in IndexedDB on this device, never uploaded.
   -------------------------------------------------------------------------- */
(() => {
  "use strict";

  const MAX_DURATION_MS = 10 * 60 * 1000;
  const MAX_DURATION_SEC = MAX_DURATION_MS / 1000;
  const MIN_RECORDING_MS = 500;
  const AUDIO_BITS_PER_SECOND = 256000; // 10 minutes is roughly 19.2 MB in IndexedDB
  const MIME_CANDIDATES = [
    "audio/webm;codecs=opus",
    "audio/ogg;codecs=opus",
    "audio/mp4",
    "audio/mp4;codecs=mp4a.40.2",
    "audio/webm",
  ];

  const DB_NAME = "tapeRecorder";
  const DB_VERSION = 1;
  const STORE_NAME = "recordings";
  const TRACK_ID = "track";
  const LEGACY_STORAGE_PREFIX = "tapeRecorder.v1";

  // -------------------------------------------------------------------------
  // Element references
  // -------------------------------------------------------------------------

  const recorderEl = document.getElementById("recorder");
  const audio = document.getElementById("player");
  const seekEl = document.getElementById("seek");
  const recordBtn = document.getElementById("recordBtn");
  const playBtn = document.getElementById("playBtn");
  const recordLabel = document.getElementById("recordLabel");
  const playLabel = document.getElementById("playLabel");
  const statusTextEl = document.getElementById("statusText");
  const currentTimeEl = document.getElementById("currentTime");
  const totalTimeEl = document.getElementById("totalTime");
  const cassetteViewportEl = document.getElementById("cassetteViewport");
  const CASSETTE_WIDTH = 460;

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  /** @type {null | { blob: Blob, mime: string, durationMs: number, createdAt: number, url: string }} */
  let savedTrack = null;

  /** 'idle' | 'playing' | 'paused' | 'starting' | 'recording' | 'saving' */
  let mode = "idle";
  let positionSec = 0;
  let pendingSeekSec = 0;
  let liveElapsedMs = 0;
  let scrubbing = false;
  let playRequestId = 0;
  let recordingRequestId = 0;
  let activeSession = null;
  let rafId = null;

  /**
   * A transient message. When `lcd` is set it replaces the status word on
   * the screen until the message clears.
   * @type {null | { text: string, tone: 'info' | 'success' | 'error', lcd: string | null }}
   */
  let notice = null;
  let noticeTimer = null;
  let storageAvailable = true;
  let storageReady = false;
  let dbPromise = null;

  // -------------------------------------------------------------------------
  // Small helpers
  // -------------------------------------------------------------------------

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  // The cassette uses the CodePen's fixed 460x270 artwork; scale it down
  // proportionally when the viewport is narrower than that.
  function fitCassette() {
    if (!cassetteViewportEl) return;
    const width = cassetteViewportEl.clientWidth;
    if (!width) return;
    const scale = Math.min(1, width / CASSETTE_WIDTH);
    cassetteViewportEl.style.setProperty("--cassette-scale", scale.toFixed(4));
  }

  function formatTime(seconds) {
    const safe = Math.max(0, Math.floor(seconds + 1e-6));
    const mins = Math.floor(safe / 60);
    const secs = safe % 60;
    return `${mins}:${String(secs).padStart(2, "0")}`;
  }

  function currentTrack() {
    return savedTrack;
  }

  function trackDurationSec() {
    return savedTrack ? savedTrack.durationMs / 1000 : 0;
  }

  function isBusyMode() {
    return mode === "starting" || mode === "recording" || mode === "saving";
  }

  function isQuotaError(error) {
    if (!error) return false;
    return (
      error.name === "QuotaExceededError" ||
      error.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
      error.code === 22 ||
      error.code === 1014
    );
  }

  // -------------------------------------------------------------------------
  // Storage
  // -------------------------------------------------------------------------

  function openDatabase() {
    if (dbPromise) return dbPromise;
    const opening = new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB is unavailable"));
        return;
      }
      let request;
      try {
        request = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (error) {
        reject(error);
        return;
      }
      let settled = false;
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "id" });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (settled) {
          // The promise already rejected (e.g. blocked); don't leak this connection.
          try {
            db.close();
          } catch (_error) {
            // ignore
          }
          return;
        }
        settled = true;
        db.onversionchange = () => {
          try {
            db.close();
          } catch (_error) {
            // ignore
          }
          if (dbPromise === opening) dbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        if (settled) return;
        settled = true;
        reject(request.error || new Error("Couldn't open local database"));
      };
      request.onblocked = () => {
        if (settled) return;
        settled = true;
        reject(new Error("Local database is blocked"));
      };
    });
    dbPromise = opening;
    opening.catch(() => {
      if (dbPromise === opening) dbPromise = null;
    });
    return opening;
  }

  function runTransaction(mode, operation) {
    return openDatabase().then(
      (db) =>
        new Promise((resolve, reject) => {
          let result;
          let failure = null;
          let transaction;
          try {
            transaction = db.transaction(STORE_NAME, mode);
          } catch (error) {
            reject(error);
            return;
          }
          transaction.oncomplete = () => resolve(result);
          transaction.onerror = () =>
            reject(failure || transaction.error || new Error("Local database error"));
          transaction.onabort = () =>
            reject(failure || transaction.error || new Error("Local database was interrupted"));
          try {
            const request = operation(transaction.objectStore(STORE_NAME));
            request.onsuccess = () => {
              result = request.result;
            };
            request.onerror = () => {
              failure = request.error;
              // The transaction abort handler reports the failure.
            };
          } catch (error) {
            try {
              transaction.abort();
            } catch (_abortError) {
              // ignore
            }
            reject(error);
          }
        })
    );
  }

  function parseStoredTrack(stored) {
    if (!stored || typeof stored !== "object") return null;
    const blob = stored.blob;
    if (!(blob instanceof Blob) || blob.size === 0) return null;

    const mime =
      typeof stored.mime === "string" && stored.mime.startsWith("audio/")
        ? stored.mime
        : blob.type;
    if (!mime || !mime.startsWith("audio/")) return null;

    const duration = Number(stored.durationMs);
    if (!Number.isFinite(duration) || duration <= 0) return null;

    return {
      blob,
      mime,
      durationMs: clamp(Math.round(duration), 1, MAX_DURATION_MS),
      createdAt: Number(stored.createdAt) || 0,
      url: URL.createObjectURL(blob),
    };
  }

  async function readStoredTrack() {
    const stored = await runTransaction("readonly", (store) => store.get(TRACK_ID));
    return parseStoredTrack(stored);
  }

  async function writeStoredTrack(track) {
    await runTransaction("readwrite", (store) =>
      store.put({
        id: TRACK_ID,
        blob: track.blob,
        mime: track.mime,
        durationMs: track.durationMs,
        createdAt: track.createdAt,
      })
    );
  }

  function base64ToBlob(base64, mime) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mime });
  }

  function clearLegacyStorage() {
    try {
      localStorage.removeItem(`${LEGACY_STORAGE_PREFIX}.selected`);
      for (let i = 0; i < 3; i += 1) {
        localStorage.removeItem(`${LEGACY_STORAGE_PREFIX}.track.${i}`);
      }
    } catch (_error) {
      // ignore
    }
  }

  // Move the first usable take from the old localStorage layout into IndexedDB.
  async function migrateLegacyTracks() {
    if (typeof localStorage === "undefined") return null;

    let selectedIndex = 0;
    try {
      const savedSelected = Number(localStorage.getItem(`${LEGACY_STORAGE_PREFIX}.selected`));
      if (Number.isInteger(savedSelected) && savedSelected >= 0 && savedSelected < 3) {
        selectedIndex = savedSelected;
      }
    } catch (_error) {
      // ignore
    }

    const order = [selectedIndex, 0, 1, 2].filter(
      (value, index, list) => list.indexOf(value) === index
    );

    for (const index of order) {
      let raw = null;
      try {
        raw = localStorage.getItem(`${LEGACY_STORAGE_PREFIX}.track.${index}`);
      } catch (_error) {
        return null;
      }
      if (!raw) continue;

      try {
        const stored = JSON.parse(raw);
        if (!stored || typeof stored !== "object") continue;
        if (typeof stored.data !== "string" || stored.data.length === 0) continue;
        if (typeof stored.mime !== "string" || !stored.mime.startsWith("audio/")) continue;

        const duration = Number(stored.durationMs);
        if (!Number.isFinite(duration) || duration <= 0) continue;

        const blob = base64ToBlob(stored.data, stored.mime);
        if (!blob.size) continue;

        const track = {
          blob,
          mime: stored.mime,
          durationMs: clamp(Math.round(duration), 1, MAX_DURATION_MS),
          createdAt: Number(stored.createdAt) || 0,
        };
        await writeStoredTrack(track);
        clearLegacyStorage();
        return { ...track, url: URL.createObjectURL(blob) };
      } catch (_error) {
        // Try the next legacy take.
      }
    }
    clearLegacyStorage();
    return null;
  }

  async function loadStoredTrack() {
    const track = await readStoredTrack();
    if (track) return track;
    return migrateLegacyTracks();
  }

  // -------------------------------------------------------------------------
  // Notices
  // -------------------------------------------------------------------------

  function clearNotice() {
    if (noticeTimer !== null) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
    notice = null;
  }

  function setNotice(text, tone = "info", options = {}) {
    if (noticeTimer !== null) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
    notice = { text, tone, lcd: options.lcd || null };
    const duration = options.duration === undefined ? 3500 : options.duration;
    if (duration > 0) {
      noticeTimer = setTimeout(() => {
        noticeTimer = null;
        notice = null;
        render();
      }, duration);
    }
    render();
  }

  function statusLabel() {
    if (notice && notice.lcd) return notice.lcd;
    switch (mode) {
      case "playing":
        return "PLAYING";
      case "paused":
        return "PAUSED";
      case "starting":
        return "MIC ACCESS";
      case "recording":
        return "RECORDING";
      case "saving":
        return "SAVING";
      default:
        return "READY";
    }
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  function getView() {
    if (mode === "recording" || mode === "saving") {
      const elapsedMs = clamp(liveElapsedMs, 0, MAX_DURATION_MS);
      return {
        currentLabel: formatTime(elapsedMs / 1000),
        totalLabel: formatTime(MAX_DURATION_SEC),
        max: MAX_DURATION_SEC,
        valueSec: elapsedMs / 1000,
        disabled: true,
        fillPercent: (elapsedMs / MAX_DURATION_MS) * 100,
      };
    }

    const track = currentTrack();
    const durationSec = track ? track.durationMs / 1000 : 0;
    const pos = clamp(positionSec, 0, durationSec);
    return {
      currentLabel: formatTime(pos),
      totalLabel: formatTime(track ? Math.round(track.durationMs / 1000) : 0),
      max: durationSec,
      valueSec: pos,
      disabled: !track || mode === "starting",
      fillPercent: durationSec > 0 ? (pos / durationSec) * 100 : 0,
    };
  }

  function renderTime() {
    const view = getView();

    currentTimeEl.textContent = view.currentLabel;
    totalTimeEl.textContent = view.totalLabel;

    if (!scrubbing) {
      if (seekEl.max !== String(view.max)) seekEl.max = String(view.max);
      if (seekEl.value !== String(view.valueSec)) seekEl.value = String(view.valueSec);
    }
    seekEl.style.setProperty("--progress", `${clamp(view.fillPercent, 0, 100).toFixed(2)}%`);
    seekEl.setAttribute("aria-valuetext", `${view.currentLabel} of ${view.totalLabel}`);

    const tapeProgress = clamp(view.fillPercent / 100, 0, 1);
    recorderEl.style.setProperty("--tape-progress", tapeProgress.toFixed(3));
  }

  function render() {
    const track = currentTrack();
    const busy = isBusyMode();
    const recording = mode === "recording";

    recorderEl.dataset.state = mode;

    // display
    statusTextEl.textContent = statusLabel();

    // seek slider
    const view = getView();
    seekEl.max = String(view.max);
    seekEl.disabled = view.disabled;
    if (!scrubbing) seekEl.value = String(view.valueSec);

    // record key
    recordBtn.disabled = !storageReady || !storageAvailable || mode === "starting" || mode === "saving";
    recordLabel.textContent = recording ? "STOP" : "REC";
    recordBtn.setAttribute(
      "aria-label",
      recording
        ? "Stop recording"
        : `Record${track ? ", replacing the current recording" : ""}`
    );

    // play key
    playBtn.disabled = !storageReady || !storageAvailable || busy || recording || !track;
    playLabel.textContent = mode === "playing" ? "PAUSE" : "PLAY";
    playBtn.setAttribute(
      "aria-label",
      mode === "playing" ? "Pause" : mode === "paused" ? "Resume" : "Play"
    );

    document.title = recording ? "* Recording - Tape Recorder" : "Tape Recorder";

    renderTime();
  }

  // -------------------------------------------------------------------------
  // Playback ticker (keeps the clock, slider and reels smooth)
  // -------------------------------------------------------------------------

  function tick() {
    rafId = null;

    if (mode === "playing") {
      if (!scrubbing) {
        const limit = trackDurationSec();
        let now = positionSec;
        try {
          now = audio.currentTime;
        } catch (_error) {
          // keep the last known position
        }
        if (Number.isFinite(now)) {
          positionSec = clamp(now, 0, limit);
          renderTime();
        }
      }
      startTicker();
      return;
    }

    if (mode === "recording" && activeSession) {
      liveElapsedMs = clamp(performance.now() - activeSession.startedAt, 0, MAX_DURATION_MS);
      renderTime();
      if (liveElapsedMs >= MAX_DURATION_MS) {
        stopRecording();
        return;
      }
      startTicker();
    }
  }

  function startTicker() {
    if (rafId === null) rafId = requestAnimationFrame(tick);
  }

  function stopTicker() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  // -------------------------------------------------------------------------
  // Audio element
  // -------------------------------------------------------------------------

  function setAudioSource(track) {
    try {
      audio.pause();
    } catch (_error) {
      // ignore
    }
    audio.removeAttribute("src");
    audio.load();
    if (track && track.url) {
      audio.src = track.url;
      audio.load();
    }
  }

  function applyAudioSeek(seconds) {
    if (!audio.hasAttribute("src")) return;
    if (audio.readyState < 1) return; // loadedmetadata will apply pendingSeekSec
    try {
      const target = clamp(seconds, 0, trackDurationSec());
      const mediaDuration = audio.duration;
      if (Number.isFinite(mediaDuration) && mediaDuration > 0) {
        audio.currentTime = Math.min(target, mediaDuration);
      } else {
        audio.currentTime = target;
      }
    } catch (_error) {
      // The stream may not be seekable yet; pendingSeekSec retries on metadata.
    }
  }

  function handleAudioEnded() {
    if (mode !== "playing") return;
    scrubbing = false;
    positionSec = 0;
    pendingSeekSec = 0;
    try {
      audio.currentTime = 0;
    } catch (_error) {
      // ignore
    }
    mode = "idle";
    stopTicker();
    render();
  }

  function handleAudioError() {
    if (!audio.hasAttribute("src")) return;
    if (mode !== "playing" && mode !== "paused") return;

    playRequestId += 1;
    stopTicker();
    scrubbing = false;
    positionSec = 0;
    pendingSeekSec = 0;
    try {
      audio.pause();
    } catch (_error) {
      // ignore
    }
    mode = "idle";
    setNotice("Couldn't play this recording.", "error", { lcd: "PLAY ERROR", duration: 6000 });
  }

  function handleAudioMetadata() {
    // Reconcile the wall-clock duration estimate with the media's real
    // duration when the browser reports a finite one. MediaRecorder blobs
    // (notably WebM in Chrome) often report Infinity, so only trust finite
    // values.
    if (savedTrack && Number.isFinite(audio.duration) && audio.duration > 0) {
      const actualMs = Math.round(audio.duration * 1000);
      if (Math.abs(actualMs - savedTrack.durationMs) > 500) {
        savedTrack.durationMs = clamp(actualMs, 1, MAX_DURATION_MS);
        renderTime();
      }
    }
    if (pendingSeekSec > 0) applyAudioSeek(pendingSeekSec);
  }

  // -------------------------------------------------------------------------
  // Playback
  // -------------------------------------------------------------------------

  async function togglePlayback() {
    if (mode === "starting" || mode === "recording" || mode === "saving") return;
    const track = currentTrack();
    if (!track) return;

    clearNotice();

    if (mode === "playing") {
      playRequestId += 1;
      try {
        audio.pause();
        positionSec = clamp(audio.currentTime, 0, track.durationMs / 1000);
      } catch (_error) {
        // keep last known position
      }
      pendingSeekSec = positionSec;
      mode = "paused";
      stopTicker();
      render();
      return;
    }

    // Paused, or idle after cueing with the slider.
    const durationSec = track.durationMs / 1000;
    let startAt = clamp(positionSec, 0, durationSec);
    if (startAt >= durationSec - 0.05) startAt = 0; // replay from the top if cued at the end

    positionSec = startAt;
    pendingSeekSec = startAt;
    mode = "playing";
    const token = ++playRequestId;
    stopTicker();
    render();
    startTicker();

    try {
      applyAudioSeek(startAt);
      await audio.play();
    } catch (error) {
      if (token !== playRequestId) return; // paused, switched track or started recording

      stopTicker();
      try {
        audio.pause();
      } catch (_error) {
        // ignore
      }
      positionSec = startAt;
      pendingSeekSec = startAt;
      mode = "paused";
      if (error && error.name === "AbortError") {
        render();
        return;
      }
      setNotice("Couldn't start playback. Tap PLAY to try again.", "error", {
        lcd: "PLAY ERROR",
        duration: 5000,
      });
    }
  }

  function handleSeekInput() {
    if (mode === "starting" || mode === "recording" || mode === "saving") return;
    const track = currentTrack();
    if (!track) return;

    scrubbing = true;
    const durationSec = track.durationMs / 1000;
    const value = clamp(Number(seekEl.value) || 0, 0, durationSec);
    positionSec = value;
    pendingSeekSec = value;
    applyAudioSeek(value);
    renderTime();
  }

  function handleSeekKeydown(event) {
    if (seekEl.disabled || isBusyMode()) return;
    const track = currentTrack();
    if (!track) return;

    const stepByKey = {
      ArrowLeft: -1,
      ArrowDown: -1,
      ArrowRight: 1,
      ArrowUp: 1,
      PageDown: -10,
      PageUp: 10,
    };
    const durationSec = track.durationMs / 1000;
    let target = null;

    if (Object.prototype.hasOwnProperty.call(stepByKey, event.key)) {
      target = (Number(seekEl.value) || 0) + stepByKey[event.key];
    } else if (event.key === "Home") {
      target = 0;
    } else if (event.key === "End") {
      target = durationSec;
    }
    if (target === null) return;

    event.preventDefault();
    seekEl.value = String(clamp(target, 0, durationSec));
    scrubbing = false;
    handleSeekInput();
    commitSeek();
  }

  function commitSeek() {
    if (!scrubbing) return;
    scrubbing = false;

    if (mode === "idle" || mode === "playing" || mode === "paused") {
      const track = currentTrack();
      if (track) {
        const durationSec = track.durationMs / 1000;
        const value = clamp(Number(seekEl.value) || 0, 0, durationSec);
        positionSec = value;
        pendingSeekSec = value;
        applyAudioSeek(value);
      }
    }
    renderTime();
  }

  // -------------------------------------------------------------------------
  // Recording
  // -------------------------------------------------------------------------

  function describeMicError(error) {
    switch (error && error.name) {
      case "NotAllowedError":
      case "PermissionDeniedError":
      case "SecurityError":
        return {
          lcd: "MIC OFF",
          message: "Microphone access is blocked. Allow it in your browser and try again.",
        };
      case "NotFoundError":
      case "DevicesNotFoundError":
        return { lcd: "NO MIC", message: "No microphone was found on this device." };
      case "NotReadableError":
      case "TrackStartError":
        return {
          lcd: "MIC BUSY",
          message: "The microphone is busy or unavailable. Close other apps using it and try again.",
        };
      case "InsecureContextError":
        return {
          lcd: "NO HTTPS",
          message: "Recording needs a secure HTTPS connection (or localhost).",
        };
      case "UnsupportedError":
        return { lcd: "NO REC", message: "Recording isn't supported in this browser." };
      default:
        return { lcd: "MIC ERROR", message: "Couldn't access the microphone. Please try again." };
    }
  }

  function pickMimeType() {
    if (typeof MediaRecorder === "undefined") return "";
    if (typeof MediaRecorder.isTypeSupported !== "function") return "";
    for (const candidate of MIME_CANDIDATES) {
      try {
        if (MediaRecorder.isTypeSupported(candidate)) return candidate;
      } catch (_error) {
        // try the next candidate
      }
    }
    return "";
  }

  function createRecorder(stream, mime) {
    const attempts = [];
    if (mime) {
      attempts.push({ mimeType: mime, audioBitsPerSecond: AUDIO_BITS_PER_SECOND });
      attempts.push({ mimeType: mime });
    }
    attempts.push({ audioBitsPerSecond: AUDIO_BITS_PER_SECOND });
    attempts.push(undefined);

    let lastError = null;
    for (const options of attempts) {
      try {
        return options ? new MediaRecorder(stream, options) : new MediaRecorder(stream);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error("MediaRecorder is unavailable");
  }

  async function getMicrophoneStream() {
    if (!window.isSecureContext) {
      const error = new Error("Recording needs HTTPS");
      error.name = "InsecureContextError";
      throw error;
    }
    if (
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function" ||
      typeof MediaRecorder === "undefined"
    ) {
      const error = new Error("Recording is not supported");
      error.name = "UnsupportedError";
      throw error;
    }

    const preferred = {
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: { ideal: 2 },
        sampleRate: { ideal: 48000 },
      },
      video: false,
    };

    try {
      return await navigator.mediaDevices.getUserMedia(preferred);
    } catch (error) {
      // Some browsers reject unsupported constraints; ask plainly.
      if (error && (error.name === "OverconstrainedError" || error.name === "TypeError")) {
        return navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      }
      throw error;
    }
  }

  function stopStream(stream) {
    if (!stream) return;
    try {
      stream.getTracks().forEach((track) => track.stop());
    } catch (_error) {
      // ignore
    }
  }

  function restorePreviousTake(session, message, lcd) {
    const previousTrack = session.previousTrack;
    liveElapsedMs = 0;
    positionSec = previousTrack
      ? clamp(session.previousPosition, 0, previousTrack.durationMs / 1000)
      : 0;
    pendingSeekSec = positionSec;
    scrubbing = false;
    mode = session.previousMode === "playing" ? "paused" : session.previousMode;
    if (mode === "starting" || mode === "recording" || mode === "saving") mode = "idle";

    stopTicker();
    applyAudioSeek(positionSec);
    setNotice(message, "error", { lcd, duration: 6500 });
  }

  function abortStart(session, message, lcd) {
    if (session.stream) stopStream(session.stream);
    restorePreviousTake(session, message, lcd);
  }

  async function startRecording() {
    if (mode === "starting" || mode === "recording" || mode === "saving") return;

    clearNotice();

    const previousMode = mode;
    const previousTrack = savedTrack;

    let previousPosition = clamp(positionSec, 0, trackDurationSec());
    if (previousMode === "playing") {
      try {
        previousPosition = clamp(audio.currentTime, 0, trackDurationSec());
      } catch (_error) {
        // keep positionSec
      }
    }

    // Stop playback before the microphone takes over.
    playRequestId += 1;
    stopTicker();
    try {
      audio.pause();
    } catch (_error) {
      // ignore
    }

    const session = {
      previousMode,
      previousPosition,
      previousTrack,
      stream: null,
      recorder: null,
      chunks: [],
      mime: "",
      startedAt: 0,
      timerId: null,
      stopping: false,
      failed: false,
      finalized: false,
    };

    const requestId = ++recordingRequestId;
    mode = "starting";
    render();

    let stream;
    try {
      stream = await getMicrophoneStream();
    } catch (error) {
      if (requestId !== recordingRequestId) return;
      const info = describeMicError(error);
      restorePreviousTake(session, info.message, info.lcd);
      return;
    }

    if (requestId !== recordingRequestId) {
      stopStream(stream);
      return;
    }
    session.stream = stream;

    let recorder;
    try {
      recorder = createRecorder(stream, pickMimeType());
    } catch (_error) {
      abortStart(session, "Recording isn't supported in this browser.", "NO REC");
      return;
    }
    session.recorder = recorder;
    session.mime = recorder.mimeType || "";

    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) session.chunks.push(event.data);
      // Data events keep arriving in the background; use them as an extra
      // guard so a tape can never run past its ten-minute limit.
      if (
        session === activeSession &&
        mode === "recording" &&
        performance.now() - session.startedAt >= MAX_DURATION_MS
      ) {
        stopRecording();
      }
    };
    recorder.onerror = (event) => {
      handleRecorderError(session, event && event.error ? event.error : event);
    };
    recorder.onstop = () => {
      finalizeRecording(session);
    };

    session.startedAt = performance.now();
    try {
      recorder.start(1000);
    } catch (_error) {
      abortStart(session, "Recording couldn't start. Please try again.", "REC ERROR");
      return;
    }

    activeSession = session;

    // If the microphone is unplugged or taken over by the OS, keep what we have.
    stream.getAudioTracks().forEach((audioTrack) => {
      audioTrack.addEventListener(
        "ended",
        () => {
          if (session === activeSession && mode === "recording") stopRecording();
        },
        { once: true }
      );
    });

    mode = "recording";
    positionSec = 0;
    pendingSeekSec = 0;
    liveElapsedMs = 0;

    const remaining = Math.max(0, MAX_DURATION_MS - (performance.now() - session.startedAt));
    session.timerId = setTimeout(() => {
      if (session === activeSession && mode === "recording") stopRecording();
    }, remaining + 10);

    render();
    startTicker();
  }

  function stopRecording() {
    const session = activeSession;
    if (!session || session.stopping || mode !== "recording") return;

    session.stopping = true;
    if (session.timerId !== null) {
      clearTimeout(session.timerId);
      session.timerId = null;
    }

    liveElapsedMs = clamp(performance.now() - session.startedAt, 0, MAX_DURATION_MS);
    mode = "saving";
    render();

    try {
      if (session.recorder.state !== "inactive") {
        session.recorder.stop();
      } else {
        finalizeRecording(session);
      }
    } catch (error) {
      handleRecorderError(session, error);
    }
  }

  function handleRecorderError(session, error) {
    if (session !== activeSession || session.failed) return;

    session.failed = true;
    session.finalized = true;
    if (session.timerId !== null) clearTimeout(session.timerId);
    activeSession = null;

    stopStream(session.stream);
    try {
      if (session.recorder && session.recorder.state !== "inactive") session.recorder.stop();
    } catch (_error) {
      // ignore
    }
    session.chunks = [];

    restorePreviousTake(session, "Recording failed. Please try again.", "REC ERROR");
  }

  async function finalizeRecording(session) {
    if (session.failed) return;
    if (session.finalized) return;
    if (session !== activeSession) return;

    session.finalized = true;
    if (session.timerId !== null) {
      clearTimeout(session.timerId);
      session.timerId = null;
    }
    stopStream(session.stream);

    if (mode === "recording") {
      liveElapsedMs = clamp(performance.now() - session.startedAt, 0, MAX_DURATION_MS);
      mode = "saving";
      render();
    }

    activeSession = null;

    const elapsedMs = clamp(liveElapsedMs, 0, MAX_DURATION_MS);
    const mime =
      session.mime ||
      (session.chunks[0] && session.chunks[0].type) ||
      "audio/webm";
    const blob = new Blob(session.chunks, { type: mime });
    session.chunks = [];

    if (elapsedMs < MIN_RECORDING_MS || blob.size === 0) {
      restorePreviousTake(session, "Too short - nothing was saved.", "TOO SHORT");
      return;
    }

    render();

    let newUrl = null;
    try {
      const durationMs = Math.max(1, Math.round(elapsedMs));
      const createdAt = Date.now();
      const newTrack = {
        blob,
        mime,
        durationMs,
        createdAt,
        url: null,
      };

      // IndexedDB replaces the record atomically: on failure the old take stays.
      await writeStoredTrack(newTrack);

      newUrl = URL.createObjectURL(blob);
      newTrack.url = newUrl;

      const oldTrack = savedTrack;

      // Detach the old blob URL before revoking it.
      try {
        audio.pause();
      } catch (_error) {
        // ignore
      }
      audio.removeAttribute("src");
      audio.load();
      if (oldTrack && oldTrack.url) URL.revokeObjectURL(oldTrack.url);

      savedTrack = newTrack;
      liveElapsedMs = 0;
      positionSec = 0;
      pendingSeekSec = 0;
      scrubbing = false;
      mode = "idle";

      audio.src = newTrack.url;
      audio.load();
      render();
    } catch (error) {
      if (newUrl) URL.revokeObjectURL(newUrl);
      const quota = isQuotaError(error);
      let message;
      if (quota) {
        message = session.previousTrack
          ? "Storage is full - the previous take was kept."
          : "Storage is full - the recording wasn't saved.";
      } else {
        message = "Couldn't save the recording on this device.";
      }
      restorePreviousTake(session, message, quota ? "FULL" : "SAVE ERROR");
    }
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  function bindEvents() {
    recordBtn.addEventListener("click", () => {
      if (mode === "recording") {
        stopRecording();
      } else {
        startRecording();
      }
    });

    playBtn.addEventListener("click", () => {
      togglePlayback();
    });

    seekEl.addEventListener("pointerdown", () => {
      if (!seekEl.disabled) scrubbing = true;
    });
    seekEl.addEventListener("input", handleSeekInput);
    seekEl.addEventListener("change", commitSeek);
    seekEl.addEventListener("keydown", handleSeekKeydown);
    seekEl.addEventListener("keyup", commitSeek);
    seekEl.addEventListener("blur", commitSeek);
    window.addEventListener("pointerup", commitSeek);
    window.addEventListener("pointercancel", commitSeek);
    window.addEventListener("resize", fitCassette);

    audio.addEventListener("ended", handleAudioEnded);
    audio.addEventListener("error", handleAudioError);
    audio.addEventListener("loadedmetadata", handleAudioMetadata);

    window.addEventListener("beforeunload", (event) => {
      if (mode === "recording" || mode === "starting" || mode === "saving") {
        event.preventDefault();
        event.returnValue = "";
      }
    });

    window.addEventListener("pagehide", () => {
      recordingRequestId += 1;
      if (activeSession) {
        const session = activeSession;
        activeSession = null;
        session.failed = true;
        session.finalized = true;
        if (session.timerId !== null) clearTimeout(session.timerId);
        stopStream(session.stream);
        try {
          if (session.recorder && session.recorder.state !== "inactive") session.recorder.stop();
        } catch (_error) {
          // ignore
        }
      }
      stopTicker();
      try {
        audio.pause();
      } catch (_error) {
        // ignore
      }
    });

    window.addEventListener("pageshow", (event) => {
      if (event.persisted) window.location.reload();
    });
  }

  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    const isLocal = location.hostname === "localhost" || location.hostname === "127.0.0.1";
    if (location.protocol !== "https:" && !isLocal) return;

    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => {
        // The recorder works fine without offline support.
      });
    });
  }

  // -------------------------------------------------------------------------
  // Boot
  // -------------------------------------------------------------------------

  async function init() {
    bindEvents();
    fitCassette();
    setAudioSource(null);
    render();
    registerServiceWorker();

    try {
      const track = await loadStoredTrack();
      if (track) {
        savedTrack = track;
        setAudioSource(track);
      }
      storageAvailable = true;
    } catch (_error) {
      storageAvailable = false;
      notice = {
        text: "Local storage is unavailable - recordings can't be saved in this browser.",
        tone: "error",
        lcd: "NO STORAGE",
      };
    }

    storageReady = true;
    render();
  }

  init();
})();
