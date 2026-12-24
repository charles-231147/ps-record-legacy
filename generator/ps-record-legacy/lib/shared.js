// ES5-era ports of the UXP plugin's pure logic, so they run on Photoshop CC 2017's Node 4.
// Each section matches a file in ../../../../src. Keep them in step: legacy/tests/parity.test.js
// runs both versions on the same inputs (with a modern Node) and fails if they differ.
"use strict";

function pad(text, length) {
  text = String(text);
  while (text.length < length) text = "0" + text;
  return text;
}

function includes(list, value) {
  return list.indexOf(value) !== -1;
}

function isFiniteNumber(value) {
  return typeof value === "number" && isFinite(value);
}

// ---- src/capture/triggerPolicy.js ----

const DEFAULT_TRIGGER_SETTINGS = {
  mode: "interval",
  intervalSeconds: 10,
  historyCount: 5,
  idleSeconds: 30,
  settleSeconds: 1,
  maxDeferSeconds: 15
};

function createTriggerState(now) {
  return {
    lastSeenMarker: null,
    lastCapturedMarker: null,
    lastActivityAt: now,
    lastCaptureAt: null,
    changesSinceCapture: 0,
    dueSince: null
  };
}

// Here the marker is a count of image changes, not a history state ID. The rules are the same:
// a capture waits for a short break in painting (settleSeconds), but never longer than maxDeferSeconds.
function evaluateTrigger(state, settings, now, marker) {
  if (marker === null || marker === undefined) return { capture: false, reason: "no-document" };

  if (marker !== state.lastSeenMarker) {
    if (state.lastSeenMarker !== null) state.changesSinceCapture += 1;
    state.lastSeenMarker = marker;
    state.lastActivityAt = now;
  }

  if (marker === state.lastCapturedMarker) return { capture: false, reason: "unchanged" };
  if (state.lastCaptureAt === null) return { capture: true, reason: "first" };
  if (now - state.lastActivityAt >= settings.idleSeconds * 1000) return { capture: false, reason: "idle" };

  const useInterval = settings.mode === "interval" || settings.mode === "both";
  const useHistory = settings.mode === "history" || settings.mode === "both";
  let reason = null;
  if (useInterval && now - state.lastCaptureAt >= settings.intervalSeconds * 1000) reason = "interval";
  else if (useHistory && state.changesSinceCapture >= settings.historyCount) reason = "history";
  if (!reason) return { capture: false, reason: "waiting" };

  if (state.dueSince === null) state.dueSince = now;
  const stillPainting = now - state.lastActivityAt < settings.settleSeconds * 1000;
  const deferredTooLong = now - state.dueSince >= settings.maxDeferSeconds * 1000;
  if (stillPainting && !deferredTooLong) return { capture: false, reason: "settling" };
  return { capture: true, reason: reason };
}

function markCaptured(state, now, marker) {
  state.lastCapturedMarker = marker;
  state.lastCaptureAt = now;
  state.changesSinceCapture = 0;
  state.dueSince = null;
}

function normalizeTriggerSettings(raw) {
  const positive = function (value, fallback) {
    const number = Number(value);
    return isFiniteNumber(number) && number > 0 ? number : fallback;
  };
  const zeroOrMore = function (value, fallback) {
    const number = value === "" || value === null || value === undefined ? NaN : Number(value);
    return isFiniteNumber(number) && number >= 0 ? number : fallback;
  };
  const defaults = DEFAULT_TRIGGER_SETTINGS;
  return {
    mode: includes(["interval", "history", "both"], raw.mode) ? raw.mode : defaults.mode,
    intervalSeconds: positive(raw.intervalSeconds, defaults.intervalSeconds),
    historyCount: Math.max(1, Math.round(positive(raw.historyCount, defaults.historyCount))),
    idleSeconds: positive(raw.idleSeconds, defaults.idleSeconds),
    settleSeconds: zeroOrMore(raw.settleSeconds, defaults.settleSeconds),
    maxDeferSeconds: zeroOrMore(raw.maxDeferSeconds, defaults.maxDeferSeconds)
  };
}

function captureTargetSize(docWidth, docHeight, maxLongEdge) {
  if (Math.max(docWidth, docHeight) <= maxLongEdge) return null;
  return docWidth >= docHeight ? { width: maxLongEdge } : { height: maxLongEdge };
}

// ---- src/dedupe/dedupe.js ----

const SIGNATURE_SIZE = 32;
const DEFAULT_THRESHOLD = 0.1;
const MAX_SAMPLES_PER_EDGE = 640;

// grayTimes1000(x, y) returns the pixel's gray value times 1000, as the original sums it.
function makeSignatureFrom(width, height, grayTimes1000) {
  const step = Math.max(1, Math.floor(Math.max(width, height) / MAX_SAMPLES_PER_EDGE));
  let hex = "";
  for (let cellY = 0; cellY < SIGNATURE_SIZE; cellY += 1) {
    const top = Math.floor(cellY * height / SIGNATURE_SIZE);
    const bottom = Math.max(top + 1, Math.floor((cellY + 1) * height / SIGNATURE_SIZE));
    for (let cellX = 0; cellX < SIGNATURE_SIZE; cellX += 1) {
      const left = Math.floor(cellX * width / SIGNATURE_SIZE);
      const right = Math.max(left + 1, Math.floor((cellX + 1) * width / SIGNATURE_SIZE));
      let sum = 0;
      let count = 0;
      for (let y = top; y < bottom; y += step) {
        for (let x = left; x < right; x += step) {
          sum += grayTimes1000(x, y);
          count += 1;
        }
      }
      hex += pad(Math.round(sum / (1000 * count)).toString(16), 2);
    }
  }
  return hex;
}

// Same as the original: interleaved RGB, RGBA or gray pixels.
function makeSignature(pixels, width, height, components) {
  return makeSignatureFrom(width, height, function (x, y) {
    const i = (y * width + x) * components;
    return components < 3 ? 1000 * pixels[i] : 299 * pixels[i] + 587 * pixels[i + 1] + 114 * pixels[i + 2];
  });
}

function signatureDifference(a, b) {
  const cells = SIGNATURE_SIZE * SIGNATURE_SIZE;
  let total = 0;
  for (let i = 0; i < cells; i += 1) {
    total += Math.abs(parseInt(a.substr(i * 2, 2), 16) - parseInt(b.substr(i * 2, 2), 16));
  }
  return total / cells;
}

function compareToLastKept(lastKept, candidate, threshold) {
  if (!lastKept || !lastKept.signature || !candidate.signature) return { duplicate: false, difference: null };
  if (lastKept.docWidth !== candidate.docWidth || lastKept.docHeight !== candidate.docHeight) {
    return { duplicate: false, difference: null };
  }
  const difference = signatureDifference(lastKept.signature, candidate.signature);
  return { duplicate: difference < threshold, difference: difference };
}

function normalizeThreshold(value) {
  const number = Number(value);
  return value !== "" && isFiniteNumber(number) && number >= 0 ? number : DEFAULT_THRESHOLD;
}

// ---- src/storage/manifest.js ----

const MANIFEST_VERSION = 1;
const PENDING_LAST_FILE = "pending-last.jpg";

function createSessionId(now, random) {
  return "s" + now.toString(36) + "-" + pad(Math.floor(random * 0xffffffff).toString(16), 8);
}

function createManifest(sessionId, documentName, createdAt) {
  return {
    version: MANIFEST_VERSION,
    sessionId: sessionId,
    documentName: documentName,
    createdAt: createdAt,
    nextFrameNumber: 1,
    frames: []
  };
}

function frameFileName(frameNumber) {
  return pad(frameNumber, 6) + ".jpg";
}

function nextFrameFile(manifest) {
  return frameFileName(manifest.nextFrameNumber);
}

function appendFrame(manifest, info) {
  const previous = manifest.frames[manifest.frames.length - 1];
  if (previous) previous.signature = null;
  delete manifest.pendingLast;
  const entry = {
    file: nextFrameFile(manifest),
    docWidth: info.docWidth,
    docHeight: info.docHeight,
    timestamp: info.timestamp,
    historyMarker: info.historyMarker,
    signature: info.signature === undefined ? null : info.signature,
    bytes: info.bytes
  };
  manifest.frames.push(entry);
  manifest.nextFrameNumber += 1;
  return entry;
}

function setPendingLast(manifest, info) {
  manifest.pendingLast = {
    file: PENDING_LAST_FILE,
    docWidth: info.docWidth,
    docHeight: info.docHeight,
    timestamp: info.timestamp,
    historyMarker: info.historyMarker,
    signature: null,
    bytes: info.bytes
  };
  return manifest.pendingLast;
}

function framesForExport(manifest) {
  return manifest.pendingLast ? manifest.frames.concat(manifest.pendingLast) : manifest.frames.slice();
}

function totalBytes(manifest) {
  return framesForExport(manifest).reduce(function (sum, frame) { return sum + frame.bytes; }, 0);
}

// A pause between frames counts as painting for no longer than this, the same as IDLE_MS.
const MAX_FRAME_GAP_MS = 15000;

function estimatePaintedMs(frames) {
  let total = 0;
  for (let i = 1; i < frames.length; i += 1) {
    const gap = frames[i].timestamp - frames[i - 1].timestamp;
    if (gap > 0) total += Math.min(gap, MAX_FRAME_GAP_MS);
  }
  return total;
}

function paintTimeOf(manifest) {
  if (typeof manifest.paintedMs === "number" && Number.isFinite(manifest.paintedMs)) {
    return { ms: manifest.paintedMs, estimated: manifest.paintedEstimated === true };
  }
  const ms = estimatePaintedMs(framesForExport(manifest));
  return { ms: ms, estimated: ms > 0 };
}

function serializeManifest(manifest) {
  return JSON.stringify(manifest);
}

function parseManifest(text) {
  const manifest = JSON.parse(text);
  if (!manifest || manifest.version !== MANIFEST_VERSION) throw new Error("unknown manifest version");
  if (typeof manifest.sessionId !== "string") throw new Error("manifest has no sessionId");
  if (!Array.isArray(manifest.frames)) throw new Error("manifest has no frames");
  if (!Number.isInteger(manifest.nextFrameNumber)) throw new Error("manifest has no nextFrameNumber");
  return manifest;
}

function tryParseManifest(text) {
  if (typeof text !== "string") return null;
  try {
    return parseManifest(text);
  } catch (error) {
    return null;
  }
}

function chooseManifest(mainText, backupText) {
  const main = tryParseManifest(mainText);
  const backup = tryParseManifest(backupText);
  if (main && backup) return backup.nextFrameNumber > main.nextFrameNumber ? backup : main;
  return main || backup;
}

// ---- src/layout/layout.js ----

const RESOLUTIONS = {
  360: { longEdge: 640, bitrate: 2000000 },
  720: { longEdge: 1280, bitrate: 5000000 },
  1080: { longEdge: 1920, bitrate: 10000000 },
  1440: { longEdge: 2560, bitrate: 16000000 }
};
const DEFAULT_RESOLUTION = "1080";
const SNAP_PIXELS = 2;
const ANCHORS = ["center", "top-left", "top", "top-right", "left", "right", "bottom-left", "bottom", "bottom-right"];

function resolutionInfo(resolution) {
  return RESOLUTIONS[resolution] || RESOLUTIONS[DEFAULT_RESOLUTION];
}

function roundToEven(value) {
  return Math.max(2, Math.round(value / 2) * 2);
}

function computeLayout(frames, resolution) {
  const maxWidth = Math.max.apply(null, frames.map(function (frame) { return frame.docWidth; }));
  const maxHeight = Math.max.apply(null, frames.map(function (frame) { return frame.docHeight; }));
  const scale = resolutionInfo(resolution).longEdge / Math.max(maxWidth, maxHeight);
  return { width: roundToEven(maxWidth * scale), height: roundToEven(maxHeight * scale) };
}

function placeFrame(layout, frame, anchor) {
  const scale = Math.min(layout.width / frame.docWidth, layout.height / frame.docHeight);
  const snap = function (size, full) { return full - size <= SNAP_PIXELS ? full : Math.max(1, size); };
  const width = snap(Math.round(frame.docWidth * scale), layout.width);
  const height = snap(Math.round(frame.docHeight * scale), layout.height);
  const freeX = layout.width - width;
  const freeY = layout.height - height;
  let x = Math.round(freeX / 2);
  let y = Math.round(freeY / 2);
  if (anchor.indexOf("left") !== -1) x = 0;
  if (anchor.indexOf("right") !== -1) x = freeX;
  if (anchor.indexOf("top") !== -1) y = 0;
  if (anchor.indexOf("bottom") !== -1) y = freeY;
  return { x: x, y: y, width: width, height: height };
}

// ---- src/export/exportPlan.js ----

const DEFAULT_EXPORT_SETTINGS = {
  lengthMode: "fps",
  fps: 30,
  targetSeconds: 30,
  holdSeconds: 3,
  fadeSeconds: 1,
  anchor: "center",
  background: "#000000",
  resolution: "1080"
};
const MAX_FPS = 120;

function normalizeHexColor(text) {
  const digits = String(text).trim().replace(/^#+/, "").toUpperCase();
  if (/^[0-9A-F]{6}$/.test(digits)) return "#" + digits;
  if (/^[0-9A-F]{3}$/.test(digits)) return "#" + digits.replace(/./g, "$&$&");
  return null;
}

function normalizeExportSettings(raw, anchors) {
  const defaults = DEFAULT_EXPORT_SETTINGS;
  const number = function (value) { return value === "" || value === null || value === undefined ? NaN : Number(value); };
  const fps = number(raw.fps);
  const target = number(raw.targetSeconds);
  const hold = number(raw.holdSeconds);
  const fade = number(raw.fadeSeconds);
  return {
    lengthMode: raw.lengthMode === "duration" ? "duration" : "fps",
    fps: fps > 0 ? Math.min(MAX_FPS, Math.round(fps)) || 1 : defaults.fps,
    targetSeconds: target > 0 ? target : defaults.targetSeconds,
    holdSeconds: hold >= 0 ? hold : defaults.holdSeconds,
    fadeSeconds: fade >= 0 ? fade : defaults.fadeSeconds,
    anchor: includes(anchors, raw.anchor) ? raw.anchor : defaults.anchor,
    background: normalizeHexColor(raw.background) || defaults.background,
    resolution: includes(["360", "720", "1080", "1440"], String(raw.resolution)) ? String(raw.resolution) : defaults.resolution
  };
}

function buildPlan(frameCount, settings) {
  const holdCount = Math.round(settings.holdSeconds * settings.fps);
  const fadeCount = frameCount >= 2 ? Math.round(settings.fadeSeconds * settings.fps) : 0;
  const fading = fadeCount > 0;
  let mainCount = frameCount;
  if (settings.lengthMode === "duration") {
    const available = Math.round(settings.targetSeconds * settings.fps) - holdCount - fadeCount + (fading ? 1 : 0);
    mainCount = Math.max(fading ? 2 : 1, available);
  }
  const runs = [];
  for (let i = 0; i < mainCount; i += 1) {
    const frameIndex = mainCount === 1 ? frameCount - 1 : Math.round((i * (frameCount - 1)) / (mainCount - 1));
    const lastRun = runs[runs.length - 1];
    if (lastRun && lastRun.frameIndex === frameIndex) lastRun.repeat += 1;
    else runs.push({ frameIndex: frameIndex, repeat: 1 });
  }
  if (fading) runs[runs.length - 1].fade = fadeCount;
  const totalCount = mainCount + holdCount + (fading ? fadeCount - 1 : 0);
  return { fps: settings.fps, runs: runs, mainCount: mainCount, holdCount: holdCount, fadeCount: fadeCount, totalCount: totalCount, durationSeconds: totalCount / settings.fps };
}

function buildFfmpegCommand(frameCount, plan, settings, layout, bitrate, folderPath) {
  if (bitrate === undefined) bitrate = 10000000;
  if (folderPath === undefined) folderPath = "";
  const rate = Math.max(0.01, frameCount / (plan.mainCount / plan.fps));
  const color = "0x" + settings.background.slice(1);
  const filter = "scale=" + layout.width + ":" + layout.height + ":force_original_aspect_ratio=decrease"
    + ",pad=" + layout.width + ":" + layout.height + ":(ow-iw)/2:(oh-ih)/2:color=" + color
    + ",tpad=stop_mode=clone:stop_duration=" + settings.holdSeconds
    + ",format=yuv420p";
  const separator = folderPath.indexOf("\\") !== -1 ? "\\" : "/";
  const inFolder = function (name) { return folderPath ? "\"" + folderPath.replace(/[\\/]+$/, "") + separator + name + "\"" : name; };
  return "ffmpeg -framerate " + Number(rate.toFixed(3)) + " -i " + inFolder("%06d.jpg") + " -vf \"" + filter + "\" -r " + plan.fps
    + " -c:v libx264 -b:v " + Math.round(bitrate / 1000000) + "M -movflags +faststart " + inFolder("timelapse.mp4");
}

function buildWindowsScript(relativeCommand) {
  return [
    "@echo off",
    "cd /d \"%~dp0\"",
    relativeCommand.replace(/%/g, "%%"),
    "pause",
    ""
  ].join("\r\n");
}

// ---- session folders (src/storage/sessionFolders.js) ----
// "<document name> (<session ID>)". The ID at the end links a folder to its document; folders
// named by the ID alone (before 1.5, and this plugin before 0.1.1) are still recognised.

const MAX_NAME_LENGTH = 60;
const UNTITLED = "Untitled";
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const ID_PATTERN = "[A-Za-z0-9_-]+";
const WITH_ID = new RegExp("\\((" + ID_PATTERN + ")\\)$");
const ID_ONLY = new RegExp("^" + ID_PATTERN + "$");

function safeDocumentName(documentName) {
  let name = String(documentName || "")
    .replace(/\.[A-Za-z0-9]{1,8}$/, "")
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  const characters = Array.from(name);
  if (characters.length > MAX_NAME_LENGTH) name = characters.slice(0, MAX_NAME_LENGTH).join("");
  name = name.replace(/[. ]+$/, "");
  if (RESERVED.test(name.split(".")[0])) name = name + "_";
  return name || UNTITLED;
}

function folderNameFor(documentName, sessionId) {
  return safeDocumentName(documentName) + " (" + sessionId + ")";
}

function sessionIdOfFolder(folderName) {
  const name = String(folderName || "");
  const match = WITH_ID.exec(name);
  if (match) return match[1];
  return ID_ONLY.test(name) ? name : null;
}

// ---- painting time (src/capture/paintTime.js) ----

const IDLE_MS = 15000;

function createClock() {
  return { countedMs: 0, marker: null, lastTickAt: null, runsUntil: null };
}

function tick(clock, now, marker) {
  if (clock.runsUntil !== null) {
    // The computer's clock was set back: without this, idle time would count until it caught up.
    if (now < clock.lastTickAt) clock.runsUntil = Math.min(clock.runsUntil, now + IDLE_MS);
    clock.countedMs += Math.max(0, Math.min(now, clock.runsUntil) - clock.lastTickAt);
    if (now >= clock.runsUntil) clock.runsUntil = null;
  }
  clock.lastTickAt = now;
  if (marker === null || marker === undefined || marker === clock.marker) return false;
  const edited = clock.marker !== null;
  clock.marker = marker;
  if (edited) clock.runsUntil = now + IDLE_MS;
  return edited;
}

function stopClock(clock) {
  clock.runsUntil = null;
}

function isRunning(clock) {
  return clock.runsUntil !== null;
}

function formatDuration(ms, estimated) {
  const minutes = Math.floor(Math.max(0, ms) / 60000);
  const hours = Math.floor(minutes / 60);
  const text = hours > 0 ? hours + "h " + (minutes % 60) + "m" : minutes + "m";
  return estimated && minutes > 0 ? "about " + text : text;
}

module.exports = {
  // painting time
  IDLE_MS: IDLE_MS,
  createClock: createClock,
  formatDuration: formatDuration,
  isRunning: isRunning,
  stopClock: stopClock,
  tick: tick,
  // session folders
  MAX_NAME_LENGTH: MAX_NAME_LENGTH,
  folderNameFor: folderNameFor,
  safeDocumentName: safeDocumentName,
  sessionIdOfFolder: sessionIdOfFolder,
  // trigger policy
  DEFAULT_TRIGGER_SETTINGS: DEFAULT_TRIGGER_SETTINGS,
  captureTargetSize: captureTargetSize,
  createTriggerState: createTriggerState,
  evaluateTrigger: evaluateTrigger,
  markCaptured: markCaptured,
  normalizeTriggerSettings: normalizeTriggerSettings,
  // dedupe
  DEFAULT_THRESHOLD: DEFAULT_THRESHOLD,
  SIGNATURE_SIZE: SIGNATURE_SIZE,
  compareToLastKept: compareToLastKept,
  makeSignature: makeSignature,
  makeSignatureFrom: makeSignatureFrom,
  normalizeThreshold: normalizeThreshold,
  signatureDifference: signatureDifference,
  // manifest
  PENDING_LAST_FILE: PENDING_LAST_FILE,
  appendFrame: appendFrame,
  chooseManifest: chooseManifest,
  createManifest: createManifest,
  createSessionId: createSessionId,
  estimatePaintedMs: estimatePaintedMs,
  frameFileName: frameFileName,
  framesForExport: framesForExport,
  nextFrameFile: nextFrameFile,
  paintTimeOf: paintTimeOf,
  parseManifest: parseManifest,
  serializeManifest: serializeManifest,
  setPendingLast: setPendingLast,
  totalBytes: totalBytes,
  // layout
  ANCHORS: ANCHORS,
  DEFAULT_RESOLUTION: DEFAULT_RESOLUTION,
  computeLayout: computeLayout,
  placeFrame: placeFrame,
  resolutionInfo: resolutionInfo,
  roundToEven: roundToEven,
  // export plan
  DEFAULT_EXPORT_SETTINGS: DEFAULT_EXPORT_SETTINGS,
  buildFfmpegCommand: buildFfmpegCommand,
  buildPlan: buildPlan,
  buildWindowsScript: buildWindowsScript,
  normalizeExportSettings: normalizeExportSettings,
  normalizeHexColor: normalizeHexColor
};
