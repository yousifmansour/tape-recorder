/* --------------------------------------------------------------------------
   Tape Recorder
   Three tracks. Ten minutes each. Stored in localStorage, never uploaded.
   -------------------------------------------------------------------------- */
(() => {
  "use strict";

  const TRACK_COUNT = 3;
  const TRACK_NAMES = ["A", "B", "C"];
  const MAX_DURATION_MS = 10 * 60 * 1000;
  const MAX_DURATION_SEC = MAX_DURATION_MS / 1000;
  const MIN_RECORDING_MS = 500;
  const AUDIO_BITS_PER_SECOND = 16000; // keeps three full 10-minute tapes inside a 5 MB localStorage
  const MIME_CANDIDATES = [
    "audio/webm;codecs=opus",
    "audio/ogg;codecs=opus",
    "audio/mp4",
    "audio/mp4;codecs=mp4a.40.2",
    "audio/webm",
  ];

  const STORAGE_PREFIX = "tapeRecorder.v1";
  const STORAGE_SELECTED_KEY = `${STORAGE_PREFIX}.selected`;
  const storageTrackKey = (index) => `${STORAGE_PREFIX}.track.${index}`;

  // Cassette reel geometry, in SVG user units.
  const REEL_INNER_RADIUS = 10.5;
  const REEL_OUTER_RADIUS = 25;

  // -------------------------------------------------------------------------
  // Element references
  // -------------------------------------------------------------------------

  const recorderEl = document.getElementById("recorder");
  const audio = document.getElementById("player");
  const trackButtons = Array.from(document.querySelectorAll(".track-key"));
  const seekEl = document.getElementById("seek");
  const recordBtn = document.getElementById("recordBtn");
  const playBtn = document.getElementById("playBtn");
  const recordLabel = document.getElementById("recordLabel");
  const playLabel = document.getElementById("playLabel");
  const statusTextEl = document.getElementById("statusText");
  const currentTimeEl = document.getElementById("currentTime");
  const totalTimeEl = document.getElementById("totalTime");
  const hintEl = document.getElementById("hint");
  const tapeTitleEl = document.getElementById("tapeTitle");
  const cassetteTitleEl = document.getElementById("cassetteTitle");
  const tapeLeftEl = document.getElementById("tapeLeft");
  const tapeRightEl = document.getElementById("tapeRight");

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  /** @type {Array<null | { blob: Blob, mime: string, durationMs: number, createdAt: number, url: string }>} */
  const tracks = [null, null, null];

  /** 'idle' | 'playing' | 'paused' | 'starting' | 'recording' | 'saving' */
  let mode = "idle";
  let selected = 0;
  let positionSec = 0;
  let pendingSeekSec = 0;
  let liveElapsedMs = 0;
  let scrubbing = false;
  let playRequestId = 0;
  let recordingRequestId = 0;
  let activeSession = null;
  let rafId = null;

  /**
   * A transient message shown in the hint line. When `lcd` is set it also
   * replaces the status word on the screen until the message clears.
   * @type {null | { text: string, tone: 'info' | 'success' | 'error', lcd: string | null }}
   */
  let notice = null;
  let noticeTimer = null;
  let storageAvailable = true;

  // -------------------------------------------------------------------------
  // Small helpers
  // -------------------------------------------------------------------------

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  function formatTime(seconds) {
    const safe = Math.max(0, Math.floor(seconds + 1e-6));
    const mins = Math.floor(safe / 60);
    const secs = safe % 60;
    return `${mins}:${String(secs).padStart(2, "0")}`;
  }

  function currentTrack() {
    return tracks[selected] || null;
  }

  function trackDurationSec(index) {
    const track = tracks[index];
    return track ? track.durationMs / 1000 : 0;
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

  function probeStorage() {
    try {
      const key = `${STORAGE_PREFIX}.probe`;
      localStorage.setItem(key, "1");
      localStorage.removeItem(key);
      return true;
    } catch (_error) {
      return false;
    }
  }

  function readStorage(key) {
    try {
      return localStorage.getItem(key);
    } catch (_error) {
      return null;
    }
  }

  function saveSelected() {
    try {
      localStorage.setItem(STORAGE_SELECTED_KEY, String(selected));
    } catch (_error) {
      // Selection is a convenience; failing to save it is harmless.
    }
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error || new Error("Could not read recording"));
      reader.onload = () => {
        const result = typeof reader.result === "string" ? reader.result : "";
        const comma = result.indexOf(",");
        if (comma < 0) {
          reject(new Error("Unexpected recording data"));
          return;
        }
        resolve(result.slice(comma + 1));
      };
      reader.readAsDataURL(blob);
    });
  }

  function base64ToBlob(base64, mime) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mime });
  }

  function parseStoredTrack(raw) {
    if (typeof raw !== "string" || raw.length === 0) return null;
    try {
      const stored = JSON.parse(raw);
      if (!stored || typeof stored !== "object") return null;
      if (typeof stored.data !== "string" || stored.data.length === 0) return null;
      if (typeof stored.mime !== "string" || !stored.mime.startsWith("audio/")) return null;

      const duration = Number(stored.durationMs);
      if (!Number.isFinite(duration) || duration <= 0) return null;

      const blob = base64ToBlob(stored.data, stored.mime);
      if (!blob.size) return null;

      const durationMs = clamp(Math.round(duration), 1, MAX_DURATION_MS);
      return {
        blob,
        mime: stored.mime,
        durationMs,
        createdAt: Number(stored.createdAt) || 0,
        url: URL.createObjectURL(blob),
      };
    } catch (_error) {
      return null;
    }
  }

  function loadStoredTracks() {
    for (let i = 0; i < TRACK_COUNT; i += 1) {
      const key = storageTrackKey(i);
      const raw = readStorage(key);
      if (raw === null) continue;

      const track = parseStoredTrack(raw);
      if (track) {
        tracks[i] = track;
      } else {
        // A corrupt entry only wastes space; drop it so recording can continue.
        try {
          localStorage.removeItem(key);
        } catch (_error) {
          // ignore
        }
      }
    }

    const savedSelected = readStorage(STORAGE_SELECTED_KEY);
    const parsedSelected = savedSelected === null ? NaN : Number(savedSelected);
    if (Number.isInteger(parsedSelected) && parsedSelected >= 0 && parsedSelected < TRACK_COUNT) {
      selected = parsedSelected;
    } else {
      const firstRecorded = tracks.findIndex(Boolean);
      selected = firstRecorded >= 0 ? firstRecorded : 0;
    }
  }

  // -------------------------------------------------------------------------
  // Notices and hints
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

  function defaultHint() {
    const letter = TRACK_NAMES[selected];
    const track = currentTrack();
    switch (mode) {
      case "starting":
        return "Allow microphone access to start";
      case "recording":
        return `Track ${letter} · tap STOP to finish`;
      case "saving":
        return "Saving to this device…";
      case "playing":
        return `Track ${letter} · tap PLAY to pause`;
      case "paused":
        return "Paused · tap PLAY to resume";
      default:
        return track
          ? `Track ${letter} · tap PLAY to listen`
          : "Blank tape · tap REC to start";
    }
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
        tapeProgress: elapsedMs / MAX_DURATION_MS,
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
      tapeProgress: pos / MAX_DURATION_SEC,
    };
  }

  function updateReels(progress) {
    const p = clamp(progress, 0, 1);
    const left = REEL_OUTER_RADIUS - (REEL_OUTER_RADIUS - REEL_INNER_RADIUS) * p;
    const right = REEL_INNER_RADIUS + (REEL_OUTER_RADIUS - REEL_INNER_RADIUS) * p;
    tapeLeftEl.setAttribute("r", left.toFixed(2));
    tapeRightEl.setAttribute("r", right.toFixed(2));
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

    updateReels(view.tapeProgress);
  }

  function render() {
    const track = currentTrack();
    const letter = TRACK_NAMES[selected];
    const busy = isBusyMode();
    const recording = mode === "recording";

    recorderEl.dataset.state = mode;
    recorderEl.dataset.track = letter;

    // cassette
    tapeTitleEl.textContent = `TRACK ${letter}`;
    cassetteTitleEl.textContent = `Cassette for track ${letter}`;

    // track selector keys
    for (let i = 0; i < trackButtons.length; i += 1) {
      const button = trackButtons[i];
      const hasRecording = Boolean(tracks[i]);
      button.setAttribute("aria-pressed", String(i === selected));
      button.setAttribute(
        "aria-label",
        `Track ${TRACK_NAMES[i]}, ${hasRecording ? "recorded" : "blank"}`
      );
      button.classList.toggle("has-recording", hasRecording);
      button.disabled = busy;
    }

    // display
    statusTextEl.textContent = statusLabel();

    // seek slider
    const view = getView();
    seekEl.max = String(view.max);
    seekEl.disabled = view.disabled;
    if (!scrubbing) seekEl.value = String(view.valueSec);

    // record key
    recordBtn.disabled = mode === "starting" || mode === "saving";
    recordLabel.textContent = recording ? "STOP" : "REC";
    recordBtn.setAttribute(
      "aria-label",
      recording
        ? `Stop recording on track ${letter}`
        : `Record on track ${letter}${track ? ", replacing its current recording" : ""}`
    );

    // play key
    playBtn.disabled = busy || recording || !track;
    playLabel.textContent = mode === "playing" ? "PAUSE" : "PLAY";
    playBtn.setAttribute(
      "aria-label",
      mode === "playing"
        ? `Pause track ${letter}`
        : mode === "paused"
          ? `Resume track ${letter}`
          : `Play track ${letter}`
    );

    // hint line
    hintEl.textContent = notice ? notice.text : defaultHint();
    if (notice && (notice.tone === "error" || notice.tone === "success")) {
      hintEl.dataset.tone = notice.tone;
    } else {
      delete hintEl.dataset.tone;
    }

    document.title = recording ? "● Recording — Tape Recorder" : "Tape Recorder";

    renderTime();
  }

  // -------------------------------------------------------------------------
  // Playback ticker (keeps the clock, slider and reels smooth)
  // -------------------------------------------------------------------------

  function tick() {
    rafId = null;

    if (mode === "playing") {
      if (!scrubbing) {
        const limit = trackDurationSec(selected);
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
      const target = clamp(seconds, 0, trackDurationSec(selected));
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
    setNotice("Couldn’t play this recording.", "error", { lcd: "PLAY ERROR", duration: 6000 });
  }

  function handleAudioMetadata() {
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
      if (error && error.name === "AbortError") return;

      stopTicker();
      positionSec = startAt;
      pendingSeekSec = startAt;
      mode = "paused";
      setNotice("Couldn’t start playback. Tap PLAY to try again.", "error", {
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
  // Track switching
  // -------------------------------------------------------------------------

  function selectTrack(index) {
    if (isBusyMode()) return;
    if (index === selected || index < 0 || index >= TRACK_COUNT) return;

    clearNotice();

    playRequestId += 1;
    stopTicker();
    try {
      audio.pause();
    } catch (_error) {
      // ignore
    }

    selected = index;
    mode = "idle";
    positionSec = 0;
    pendingSeekSec = 0;
    scrubbing = false;
    liveElapsedMs = 0;

    saveSelected();
    setAudioSource(tracks[selected]);
    render();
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
        return { lcd: "NO REC", message: "Recording isn’t supported in this browser." };
      default:
        return { lcd: "MIC ERROR", message: "Couldn’t access the microphone. Please try again." };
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
        channelCount: { ideal: 1 },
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

    const index = selected;
    const previousMode = mode;
    const previousTrack = tracks[index];

    let previousPosition = clamp(positionSec, 0, trackDurationSec(index));
    if (previousMode === "playing") {
      try {
        previousPosition = clamp(audio.currentTime, 0, trackDurationSec(index));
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
      index,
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
      abortStart(session, "Recording isn’t supported in this browser.", "NO REC");
      return;
    }
    session.recorder = recorder;
    session.mime = recorder.mimeType || "audio/webm";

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
      abortStart(session, "Recording couldn’t start. Please try again.", "REC ERROR");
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
    const blob = new Blob(session.chunks, { type: session.mime });
    session.chunks = [];

    if (elapsedMs < MIN_RECORDING_MS || blob.size === 0) {
      restorePreviousTake(session, "Too short — nothing was saved.", "TOO SHORT");
      return;
    }

    render();

    let newUrl = null;
    try {
      const base64 = await blobToBase64(blob);
      const durationMs = Math.max(1, Math.round(elapsedMs));
      const createdAt = Date.now();
      const stored = {
        version: 1,
        mime: session.mime,
        durationMs,
        createdAt,
        data: base64,
      };

      newUrl = URL.createObjectURL(blob);
      const newTrack = {
        blob,
        mime: session.mime,
        durationMs,
        createdAt,
        url: newUrl,
      };

      // setItem is atomic: if the quota is exceeded, the old take is untouched.
      localStorage.setItem(storageTrackKey(session.index), JSON.stringify(stored));

      const oldTrack = tracks[session.index];

      // Detach the old blob URL before revoking it.
      try {
        audio.pause();
      } catch (_error) {
        // ignore
      }
      audio.removeAttribute("src");
      audio.load();
      if (oldTrack && oldTrack.url) URL.revokeObjectURL(oldTrack.url);

      tracks[session.index] = newTrack;
      liveElapsedMs = 0;
      positionSec = 0;
      pendingSeekSec = 0;
      scrubbing = false;
      mode = "idle";

      if (session.index === selected) {
        audio.src = newTrack.url;
        audio.load();
      }

      setNotice("Saved to this device.", "success", { duration: 2600 });
    } catch (error) {
      if (newUrl) URL.revokeObjectURL(newUrl);
      const quota = isQuotaError(error);
      let message;
      if (quota) {
        message = session.previousTrack
          ? "Storage is full — the previous take was kept."
          : "Storage is full — the recording wasn’t saved.";
      } else {
        message = "Couldn’t save the recording on this device.";
      }
      restorePreviousTake(session, message, quota ? "FULL" : "SAVE ERROR");
    }
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  function bindEvents() {
    trackButtons.forEach((button, index) => {
      button.addEventListener("click", () => selectTrack(index));
    });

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

  function init() {
    storageAvailable = probeStorage();
    if (storageAvailable) {
      loadStoredTracks();
    } else {
      notice = {
        text: "Local storage is unavailable — recordings can’t be saved in this browser.",
        tone: "error",
        lcd: "NO STORAGE",
      };
    }

    bindEvents();
    setAudioSource(tracks[selected]);
    render();
    registerServiceWorker();
  }

  init();
})();
