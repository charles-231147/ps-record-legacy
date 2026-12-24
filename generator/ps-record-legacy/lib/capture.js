// The capture loop, following the UXP plugin's captureController.js. The difference is the
// trigger: Photoshop's imageChanged event is counted per document, and that count is the
// "history marker" the trigger rules see. Every failure is swallowed and recorded for the
// panel: capture must never interrupt painting.
//
// Captures run only straight after an imageChanged event, which Photoshop sends when a stroke
// ends. Reading the canvas holds Photoshop up (about 0.35 s on a 6000x6000 canvas in CC 2017),
// and right after a stroke is the one moment we know the pen is up. A capture that comes due
// between strokes waits for the next stroke to end; the timer never captures, because it can't
// tell whether a stroke is in progress. For the same reason there is no settling wait here.
"use strict";

const createPaintTracker = require("./painting.js").createPaintTracker;

const TICK_MS = 1000;
const STEP_TIMEOUT_MS = 60000;
// Reading a 6000x6000 canvas took about 1.5 s on CC 2017, but now and then Photoshop never answers
// (seen once in a minute of painting). Capture is stuck until this runs out, so it is short.
const PIXELS_TIMEOUT_MS = 15000;
const RETRY_DELAY_MS = 3000;
const STAMP_RECHECK_MS = 5 * 60 * 1000;
// A failed session lookup can take up to STEP_TIMEOUT_MS, so it isn't repeated often.
const LOOKUP_RETRY_MS = 60000;
const JPEG_QUALITY = 85;

// Layer keys that don't change what the canvas looks like.
const QUIET_LAYER_KEYS = ["id", "index", "selected", "name", "generatorSettings", "protection"];

function messageOf(error) {
  return error && error.message ? error.message : String(error);
}

// Layer keys an event can carry without changing which layers exist, their order, or which are
// hidden. A brush stroke changes "pixels" (and maybe "bounds") of one layer.
const LAYER_LIST_KEEPING_KEYS = ["id", "pixels", "bounds", "selected", "name", "generatorSettings", "protection"];
// Even when no event says the layers changed, they are read again after this long.
const LAYER_INFO_MAX_AGE_MS = 60000;

// True if, after this event, the layer list read before it still holds. Anything unexpected
// counts as a change, so at worst the list is read again.
function keepsLayerList(event) {
  if (event.metaDataOnly) return true;
  if (event.size || event.resolution || event.bounds || !event.layers) return false;
  return event.layers.every(function (layer) {
    return Object.keys(layer).every(function (key) { return LAYER_LIST_KEEPING_KEYS.indexOf(key) !== -1; });
  });
}

function layerKeysOf(event) {
  const keys = [];
  (event.layers || []).forEach(function (layer) {
    Object.keys(layer).forEach(function (key) { if (keys.indexOf(key) === -1) keys.push(key); });
  });
  return keys.join(", ");
}

// True if an imageChanged event can have changed the picture.
function isPictureChange(event) {
  if (!event || event.metaDataOnly) return false;
  if (event.size || event.resolution || event.bounds) return true;
  return Boolean(event.layers && event.layers.some(function (layer) {
    return Object.keys(layer).some(function (key) { return QUIET_LAYER_KEYS.indexOf(key) === -1; });
  }));
}

// The layers Photoshop should leave out of the picture: hidden ones, and everything inside a
// hidden group. The same rule generator-core's getDocumentPixmap uses.
function hiddenLayerIndexes(parent, hideAll) {
  return (parent.layers || []).reduce(function (hidden, layer) {
    const isHidden = hideAll || !layer.visible;
    if (isHidden) hidden.push(layer.index);
    if (layer.type === "layerSection" && layer.layers && layer.layers.length) {
      hidden = hidden.concat(hiddenLayerIndexes(layer, isHidden));
    }
    return hidden;
  }, []);
}

// What getPixmap needs to draw the whole document as it looks now.
function documentLayerSpec(info) {
  const layers = info.layers || [];
  return { firstLayerIndex: 0, lastLayerIndex: layers.length ? layers[0].index : 0, hidden: hiddenLayerIndexes(info) };
}

function docSize(info) {
  const bounds = info && info.bounds;
  if (!bounds) throw new Error("Photoshop didn't report the canvas size");
  return { width: Math.round(bounds.right - bounds.left), height: Math.round(bounds.bottom - bounds.top) };
}

// Where the pixmap sits on the scaled canvas, and the padding that fills the rest. Photoshop
// returns only the area that has pixels, so a canvas with transparent edges comes back smaller.
// Some versions report the bounds before scaling and some after, so the pixmap's own size decides.
function placePixmap(pixmap, scale, canvas) {
  const bounds = pixmap.bounds || { left: 0, top: 0, right: pixmap.width, bottom: pixmap.height };
  const reportedWidth = bounds.right - bounds.left;
  const factor = Math.abs(reportedWidth - pixmap.width) <= 1 ? 1 : scale;
  const left = Math.max(0, Math.min(canvas.width - pixmap.width, Math.round(bounds.left * factor)));
  const top = Math.max(0, Math.min(canvas.height - pixmap.height, Math.round(bounds.top * factor)));
  return {
    left: left,
    top: top,
    right: Math.max(0, canvas.width - left - pixmap.width),
    bottom: Math.max(0, canvas.height - top - pixmap.height)
  };
}

// Gray value (times 1000) of a canvas pixel, with transparency blended onto white like the saved JPEG.
function pixmapGray(pixmap, padding) {
  const channels = pixmap.channelCount || 4;
  return function (x, y) {
    const px = x - padding.left;
    const py = y - padding.top;
    if (px < 0 || py < 0 || px >= pixmap.width || py >= pixmap.height) return 255000;
    const i = (py * pixmap.width + px) * channels;
    const pixels = pixmap.pixels;
    if (channels < 4) return 299 * pixels[i] + 587 * pixels[i + 1] + 114 * pixels[i + 2];
    const alpha = pixels[i] / 255;
    const white = 255 * (1 - alpha);
    return 299 * (pixels[i + 1] * alpha + white) + 587 * (pixels[i + 2] * alpha + white) + 114 * (pixels[i + 3] * alpha + white);
  };
}

// Captures already wait for a stroke to end (see the top of this file), so the shared rules'
// "wait for a break in painting" is turned off.
function withoutSettling(settings) {
  settings.settleSeconds = 0;
  return settings;
}

function createCaptureController(deps) {
  const generator = deps.generator;
  const lib = deps.lib;
  const store = deps.store;
  const link = deps.link;
  const recordingStates = deps.recordingStates;
  const log = deps.log || function () {};
  const stepTimeoutMs = deps.stepTimeoutMs === undefined ? STEP_TIMEOUT_MS : deps.stepTimeoutMs;
  const retryDelayMs = deps.retryDelayMs === undefined ? RETRY_DELAY_MS : deps.retryDelayMs;
  const now = deps.now || Date.now;

  let settings = withoutSettling(lib.normalizeTriggerSettings({}));
  let duplicateThreshold = lib.DEFAULT_THRESHOLD;
  let captureLongEdge = 1920;
  let activeDocumentOnly = true;
  let recordByDefault = true;
  let activeDocumentId = null;
  let running = false;
  let busy = false;
  let recheck = false; // an event came in during a check, so check again when it ends
  let timer = null;
  let idleWaiters = [];
  const documents = {}; // document id -> record
  const diagnostics = { lastReason: "", lastError: "", lastCaptureMs: 0, skippedErrors: 0, lastDifference: null, saveError: "", timing: {}, lastEventKeys: "", lastLayerKeys: "", pixelTimeouts: 0, layerInfoReads: 0, layerInfoReused: 0 };

  const painting = createPaintTracker({ lib: lib, link: link, sessionLookup: sessionLookup, runExclusive: runExclusive, withTimeout: withTimeout, now: now });

  function withTimeout(promise, what, limitMs) {
    let handle = null;
    const timeout = new Promise(function (resolve, reject) {
      handle = setTimeout(function () { reject(new Error(what + " did not finish in time")); }, limitMs || stepTimeoutMs);
    });
    return Promise.race([Promise.resolve(promise), timeout]).then(function (value) {
      clearTimeout(handle);
      return value;
    }, function (error) {
      clearTimeout(handle);
      throw error;
    });
  }

  function recordFor(documentId) {
    let record = documents[documentId];
    if (!record) {
      // The change count starts at 0 when the file is first seen, so any later change counts,
      // even one that arrives before the first check.
      record = { id: documentId, trigger: lib.createTriggerState(now()), changes: 0, waitingFrom: 0, session: null, name: "", path: "", method: "", origin: "", xmpError: null, restamps: 0, duplicates: 0 };
      documents[documentId] = record;
    }
    return record;
  }

  // ---- events from Photoshop ----

  function onImageChanged(event) {
    if (!event || event.id === undefined) return;
    diagnostics.lastEventKeys = Object.keys(event).join(", ");
    if (event.closed) {
      delete documents[event.id];
      painting.forget(event.id);
      if (activeDocumentId === event.id) activeDocumentId = null;
      return;
    }
    if (event.active) activeDocumentId = event.id;
    const record = recordFor(event.id);
    if (event.file !== undefined) record.pathChanged = true;
    if (event.layers) diagnostics.lastLayerKeys = layerKeysOf(event);
    if (!keepsLayerList(event)) forgetLayerInfo(record);
    if (isPictureChange(event)) {
      // Seen before and after counting, so an edit on a file that just came to the front counts.
      if (activeDocumentId === event.id) painting.observe(event.id, record.changes);
      record.changes += 1;
      checkPainting();
      if (running) check();
    }
  }

  // The generation tells a layer read that finished after an event which changed the layers
  // not to keep its result.
  function forgetLayerInfo(record) {
    record.layerInfo = null;
    record.layerGeneration = (record.layerGeneration || 0) + 1;
  }

  // The document's size and layers. Reading them costs Photoshop ~0.1 s on a big canvas, so the
  // last answer is reused until an event says the layers or the size changed.
  function documentInfoFor(record, timing) {
    const cached = record.layerInfo;
    if (cached && now() - cached.at < LAYER_INFO_MAX_AGE_MS) {
      timing.infoMs = 0;
      diagnostics.layerInfoReused += 1;
      return Promise.resolve(cached.info);
    }
    const generation = record.layerGeneration || 0;
    const infoFlags = { compInfo: false, imageInfo: true, layerInfo: true, expandSmartObjects: false, getTextStyles: false, getFullTextStyles: false, selectedLayers: false, getCompLayerSettings: true, getDefaultLayerFX: false };
    const startedAt = now();
    return withTimeout(generator.getDocumentInfo(record.id, infoFlags), "Reading the canvas size", PIXELS_TIMEOUT_MS).then(function (info) {
      timing.infoMs = now() - startedAt;
      diagnostics.layerInfoReads += 1;
      if ((record.layerGeneration || 0) === generation) record.layerInfo = { info: info, at: startedAt };
      return info;
    });
  }

  function onCurrentDocumentChanged(documentId) {
    activeDocumentId = typeof documentId === "number" ? documentId : null;
    checkPainting();
  }

  function checkPainting() {
    painting.check(activeDocumentId, activeDocumentId === null ? null : recordFor(activeDocumentId).changes);
  }

  // The painting timer's check. Capture has its own one-second timer, and in CC 2017's Node (4)
  // both can fire before any promise runs, so capture still looks busy here every single time.
  // Waiting for it, instead of skipping, is what lets the last write happen.
  function timerCheckPainting() {
    if (busy) waitUntilIdle().then(checkPainting);
    else checkPainting();
  }

  // { session } once a document's earlier session has been looked for (session is null if it has
  // none), or null if that hasn't finished or didn't work.
  function sessionLookup(documentId) {
    const record = documents[documentId];
    return record && (record.session || record.lookedUp) ? { session: record.session } : null;
  }

  // ---- capture ----

  function recordingSaveError(work) {
    return Promise.resolve().then(work).then(function (result) {
      diagnostics.saveError = "";
      return result;
    }, function (error) {
      diagnostics.saveError = messageOf(error);
      throw error;
    });
  }

  function linkSession(record) {
    return withTimeout(link.resolve(record.id, now(), Math.random()), "Linking the file").then(function (resolved) {
      record.name = resolved.info.name || record.name;
      record.path = resolved.info.path || "";
      record.method = resolved.method;
      record.origin = resolved.origin;
      record.xmpError = resolved.xmpError;
      record.stampCheckedAt = now();
      return recordingSaveError(function () { return store.openSession(resolved.sessionId, record.name, now()); });
    }).then(function (session) {
      record.session = session;
      if (record.recording !== undefined) {
        const change = {};
        change[session.sessionId] = record.recording;
        recordingStates.save(change);
      }
      log("Linked document " + record.id + " to " + session.sessionId + " (" + record.origin + ", " + record.method + ")");
    });
  }

  // The ID is checked when the file's path changes (such as after Save As) and every few minutes.
  function restampIfDue(record) {
    if (!record.pathChanged && now() - (record.stampCheckedAt || 0) < STAMP_RECHECK_MS) return Promise.resolve();
    record.pathChanged = false;
    record.stampCheckedAt = now();
    const startedAt = now();
    return withTimeout(link.ensureStamped(record.id, record.session.sessionId), "Checking the file's ID").then(function (result) {
      diagnostics.timing.idCheckMs = now() - startedAt;
      record.name = result.info.name || record.name;
      record.path = result.info.path || "";
      if (result.found !== record.session.sessionId) record.restamps += 1;
      if (result.info.error) record.xmpError = "re-stamp: " + result.info.error;
      // After Save As the file has a new name, and its session folder follows it.
      return followName(record);
    }, function (error) {
      record.xmpError = "re-stamp: " + messageOf(error);
    });
  }

  // Renames the session's folder after its file, unless the Library gave it its own name. A
  // failed rename keeps the old folder, which still works.
  function followName(record) {
    if (!record.session || !record.name || !store.adoptName) return Promise.resolve();
    return withTimeout(store.adoptName(record.session, record.name), "Renaming the session folder").then(null, function () {});
  }

  function capture(record, marker) {
    const startedAt = now();
    const timing = {};
    let size = null;
    let scale = 1;
    let pixmap = null;
    let padding = null;

    return (record.session ? restampIfDue(record) : linkSession(record))
      .then(function () {
        // One request gives both the size and the layers, instead of getDocumentPixmap asking
        // for the layers again; usually it is the last answer, reused.
        return documentInfoFor(record, timing);
      })
      .then(function (info) {
        size = docSize(info);
        scale = Math.min(1, captureLongEdge / Math.max(size.width, size.height));
        const pixelsStartedAt = now();
        // Bilinear: on a 6000x6000 canvas in CC 2017 it read in ~350 ms against ~500 ms for
        // Photoshop's default, and looked the same at 1920. Nearest neighbour was faster still
        // but made text jagged.
        return withTimeout(generator.getPixmap(record.id, documentLayerSpec(info), {
          interpolationType: "bilinear",
          scaleX: scale,
          scaleY: scale,
          clipToDocumentBounds: true,
          convertToWorkingRGBProfile: true
        }), "Reading the canvas", PIXELS_TIMEOUT_MS).then(function (result) {
          timing.pixelsMs = now() - pixelsStartedAt;
          return result;
        }, function (error) {
          diagnostics.pixelTimeouts += 1;
          throw error;
        });
      })
      .then(function (result) {
        pixmap = result;
        if (!pixmap || !pixmap.width || !pixmap.height) throw new Error("the canvas is empty");
        const canvas = { width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) };
        padding = placePixmap(pixmap, scale, canvas);
        const signatureStartedAt = now();
        const signature = lib.makeSignatureFrom(canvas.width, canvas.height, pixmapGray(pixmap, padding));
        timing.signatureMs = now() - signatureStartedAt;

        const frames = record.session.manifest.frames;
        const candidate = { docWidth: size.width, docHeight: size.height, signature: signature };
        const comparison = lib.compareToLastKept(frames[frames.length - 1], candidate, duplicateThreshold);
        diagnostics.lastDifference = comparison.difference;
        const details = Object.assign({}, candidate, { timestamp: now(), historyMarker: marker });
        // The Library can't read a closed file's metadata, so the timelapse keeps a copy to show.
        const painted = painting.timeFor(record.id);
        if (painted) {
          record.session.manifest.paintedMs = painted.ms;
          if (painted.estimated) record.session.manifest.paintedEstimated = true;
          else delete record.session.manifest.paintedEstimated;
        }
        const writeJpeg = function (file) {
          const encodeStartedAt = now();
          return generator.savePixmap(pixmap, file, { format: "jpg", quality: JPEG_QUALITY, ppi: 72, padding: padding })
            .then(function () { timing.encodeMs = now() - encodeStartedAt; });
        };
        const save = comparison.duplicate
          ? function () { return store.savePendingLast(record.session, writeJpeg, details); }
          : function () { return store.saveFrame(record.session, writeJpeg, details); };
        if (comparison.duplicate) record.duplicates += 1;
        return recordingSaveError(function () { return withTimeout(save(), "Saving the frame"); });
      })
      .then(function () {
        return record.path ? withTimeout(store.rememberPath(record.path, record.session.sessionId), "Saving the file path") : null;
      })
      .then(function () {
        lib.markCaptured(record.trigger, now(), marker);
        diagnostics.timing = timing;
        diagnostics.lastCaptureMs = now() - startedAt;
      });
  }

  // ---- per-document checks ----

  // Once per file, and again after a while if it failed and no session has been opened since.
  function lookUpDue(record) {
    if (!record.looked) return true;
    return !record.session && !record.lookedUp && now() >= record.lookUpAgainAt;
  }

  function lookUp(record) {
    record.looked = true;
    return withTimeout(link.findExisting(record.id), "Looking up the session").then(function (result) {
      record.name = result.info.name || record.name;
      record.path = result.info.path || "";
      const found = result.found;
      if (found) record.knownSessionId = found.sessionId;
      // Unreadable metadata may still hold an ID.
      else if (result.info.error) throw new Error(result.info.error);
      return found ? withTimeout(store.readSession(found.sessionId), "Reading the session").then(function (session) {
        if (session && !record.session) {
          record.session = session;
          record.method = found.method;
          record.origin = found.origin;
          record.xmpError = found.xmpError;
          // Nothing is capturing now, so the folder can take the file's current name.
          return followName(record);
        }
        // An unplugged drive must not pass for a deleted timelapse.
        if (!session && !store.rootAvailable()) throw new Error("the frames folder isn't available");
        return null;
      }) : null;
    }).then(function () {
      record.lookedUp = true;
    }, function (error) {
      diagnostics.lastError = "session lookup: " + messageOf(error);
      record.lookUpAgainAt = now() + LOOKUP_RETRY_MS;
    }).then(function () {
      const saved = record.knownSessionId ? recordingStates.get(record.knownSessionId) : undefined;
      record.savedRecording = saved !== undefined ? saved : (record.path ? recordingStates.get(record.path) : undefined);
    });
  }

  function isRecording(record) {
    if (record.recording !== undefined) return record.recording;
    if (record.savedRecording !== undefined) return record.savedRecording;
    return recordByDefault;
  }

  // A file you switch recording on for records right away. Any other, such as a reference file
  // you click onto, is left untouched (no session, no ID) until its picture changes.
  function stillWaitingForChange(record, marker) {
    if (record.changeSeen) return false;
    if (record.waitingFrom === undefined) record.waitingFrom = marker;
    if (marker === record.waitingFrom) return true;
    record.changeSeen = true;
    return false;
  }

  // fromTimer: a timer check keeps the state up to date but never captures.
  function checkDocument(record, fromTimer) {
    return Promise.resolve()
      .then(function () { return lookUpDue(record) ? lookUp(record) : null; })
      .then(function () {
        if (!isRecording(record)) {
          diagnostics.lastReason = "recording is off for this file";
          return null;
        }
        const marker = record.changes;
        if (stillWaitingForChange(record, marker)) {
          diagnostics.lastReason = "waiting for a change";
          return null;
        }
        const decision = lib.evaluateTrigger(record.trigger, settings, now(), marker);
        diagnostics.lastReason = decision.reason;
        if (decision.capture && fromTimer) diagnostics.lastReason = "due, waiting for a stroke to end";
        if (!decision.capture || fromTimer || now() < (record.retryAt || 0)) return null;
        return capture(record, marker);
      })
      .then(null, function (error) {
        // A failed capture may have come from a stale layer list: read it again next time.
        forgetLayerInfo(record);
        record.retryAt = now() + retryDelayMs;
        diagnostics.lastError = messageOf(error);
        diagnostics.skippedErrors += 1;
      });
  }

  function targetRecords() {
    if (activeDocumentOnly) return activeDocumentId === null ? [] : [recordFor(activeDocumentId)];
    return Object.keys(documents).map(function (id) { return documents[id]; });
  }

  // A check after an event may capture; pass { timer: true } for one that mustn't.
  function check(options) {
    const fromTimer = Boolean(options && options.timer);
    if (busy) {
      if (!fromTimer) recheck = true;
      return waitUntilIdle();
    }
    busy = true;
    recheck = false;
    return targetRecords().reduce(function (chain, record) {
      return chain.then(function () { return checkDocument(record, fromTimer); });
    }, Promise.resolve()).then(finishBusy);
  }

  function finishBusy() {
    busy = false;
    if (recheck && running) return check();
    const waiters = idleWaiters;
    idleWaiters = [];
    waiters.forEach(function (resolve) { resolve(); });
    return null;
  }

  // For other work that must not overlap a capture. Does nothing if something is in progress; a
  // capture that comes due meanwhile runs straight after.
  function runExclusive(work) {
    if (busy) return Promise.resolve();
    busy = true;
    recheck = false;
    return withTimeout(work(), "Writing the painting time").then(function () { finishBusy(); }, function (error) {
      finishBusy();
      throw error;
    });
  }

  function timerCheck() {
    if (running) check({ timer: true });
  }

  function start() {
    if (running) return;
    running = true;
    timer = setInterval(timerCheck, TICK_MS);
    timerCheck();
  }

  function pause() {
    running = false;
    if (timer) clearInterval(timer);
    timer = null;
  }

  function waitUntilIdle() {
    if (!busy) return Promise.resolve();
    return new Promise(function (resolve) { idleWaiters.push(resolve); });
  }

  // ---- panel controls ----

  function setSettings(values) {
    settings = withoutSettling(lib.normalizeTriggerSettings(values));
    if (values.activeOnly !== undefined) activeDocumentOnly = values.activeOnly !== false;
    if (values.recordByDefault !== undefined) recordByDefault = values.recordByDefault !== false;
    if (values.duplicateSensitivity !== undefined) duplicateThreshold = lib.normalizeThreshold(values.duplicateSensitivity);
    if (values.resolution !== undefined) captureLongEdge = lib.resolutionInfo(values.resolution).longEdge;
  }

  function activeRecord() {
    return activeDocumentId === null ? null : documents[activeDocumentId] || null;
  }

  // null when no file is open.
  function activeRecording() {
    const record = activeRecord();
    return record ? isRecording(record) : null;
  }

  function setActiveRecording(value) {
    const record = activeRecord();
    if (!record) return;
    record.recording = value;
    if (value) record.changeSeen = true;
    const key = record.session ? record.session.sessionId : record.knownSessionId || record.path;
    if (key) {
      const change = {};
      change[key] = value;
      recordingStates.save(change);
    }
  }

  function deleteActiveFrames() {
    const record = activeRecord();
    if (!record || !record.session) return Promise.resolve();
    const wasRunning = running;
    pause();
    return waitUntilIdle()
      .then(function () { return store.deleteFrames(record.session); })
      .then(function () { record.duplicates = 0; })
      .then(function () { if (wasRunning) start(); }, function (error) {
        if (wasRunning) start();
        throw error;
      });
  }

  // Sessions belong to a frames folder, so switching folders forgets them.
  function forgetSessions() {
    Object.keys(documents).forEach(function (id) {
      const record = documents[id];
      record.session = null;
      record.looked = false;
      record.lookedUp = false;
    });
  }

  function paintedText(painted) {
    return painted ? lib.formatDuration(painted.ms, painted.estimated) : "-";
  }

  function summary() {
    const record = activeRecord();
    const session = record && record.session;
    return {
      documentId: record ? record.id : null,
      name: record ? record.name : "",
      recording: activeRecording(),
      frames: session ? session.manifest.frames.length : 0,
      exportableFrames: session ? lib.framesForExport(session.manifest).length : 0,
      bytes: session ? lib.totalBytes(session.manifest) : 0,
      duplicates: record ? record.duplicates : 0,
      paintedText: paintedText(record && painting.timeFor(record.id)),
      sessionId: session ? session.sessionId : "",
      method: record ? record.method : "",
      origin: record ? record.origin : "",
      xmpError: record ? record.xmpError : null,
      restamps: record ? record.restamps : 0,
      changes: record ? record.changes : 0
    };
  }

  return {
    activeRecord: activeRecord,
    activeRecording: activeRecording,
    check: check,
    deleteActiveFrames: deleteActiveFrames,
    diagnostics: diagnostics,
    forgetSessions: forgetSessions,
    isRunning: function () { return running; },
    onCurrentDocumentChanged: onCurrentDocumentChanged,
    onImageChanged: onImageChanged,
    painting: painting,
    pause: pause,
    setActiveRecording: setActiveRecording,
    setSettings: setSettings,
    start: start,
    // Separate from start and pause: painting time counts even while capture is paused.
    startPainting: function () { painting.start(timerCheckPainting); },
    summary: summary,
    waitUntilIdle: waitUntilIdle
  };
}

module.exports = { createCaptureController: createCaptureController, documentLayerSpec: documentLayerSpec, isPictureChange: isPictureChange, keepsLayerList: keepsLayerList, placePixmap: placePixmap, pixmapGray: pixmapGray };
