// Tests for the legacy Generator plugin. Written for Node 4 (Photoshop CC 2017's Generator), so
// run them with that Node to catch syntax it doesn't support:
//   "C:\Program Files\Adobe\Adobe Photoshop CC 2017\node.exe" legacy\tests\legacy.test.js
// The export tests need ffmpeg and ffprobe on the PATH; they are skipped without them.
"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const childProcess = require("child_process");

const pluginDir = path.join(__dirname, "..", "generator", "ps-record-legacy");
const lib = require(path.join(pluginDir, "lib", "shared.js"));
const storeLib = require(path.join(pluginDir, "lib", "store.js"));
const captureLib = require(path.join(pluginDir, "lib", "capture.js"));
const exporterLib = require(path.join(pluginDir, "lib", "exporter.js"));
const serverLib = require(path.join(pluginDir, "lib", "server.js"));
const linkLib = require(path.join(pluginDir, "lib", "link.js"));

const tests = [];
function test(name, fn) {
  tests.push({ name: name, fn: fn });
}

const tempRoot = path.join(process.env.PSR_TEST_TMP || os.tmpdir(), "psr-legacy-test-" + Date.now());
let tempCount = 0;
function tempDir() {
  tempCount += 1;
  const dir = path.join(tempRoot, String(tempCount));
  storeLib.ensureFolder(dir);
  return dir;
}

function hasTool(name) {
  try {
    return childProcess.spawnSync(name, ["-version"]).status === 0;
  } catch (error) {
    return false;
  }
}

function run(command, args) {
  const result = childProcess.spawnSync(command, args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(command + " failed: " + result.stderr);
  return result.stdout;
}

// A plain JPEG of one colour, made with ffmpeg.
function makeJpeg(file, width, height, color) {
  run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=" + color + ":s=" + width + "x" + height, "-frames:v", "1", file]);
}

// With PSR_TEST_BUNDLED=1, exports use the ffmpeg in the plugin's bin folder (what releases ship);
// otherwise the one on the PATH.
function exporterHome() {
  return process.env.PSR_TEST_BUNDLED === "1" ? pluginDir : tempDir();
}

function probeFrames(file) {
  const out = run("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames,width,height,r_frame_rate", "-of", "json", file]);
  return JSON.parse(out).streams[0];
}

// The colour of one pixel of one video frame, as [r, g, b].
function pixelAt(file, frameIndex, x, y) {
  const result = childProcess.spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", file,
    "-vf", "select=eq(n\\," + frameIndex + "),format=rgb24,crop=1:1:" + x + ":" + y, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
  return [result.stdout[0], result.stdout[1], result.stdout[2]];
}

function near(actual, expected, tolerance, what) {
  for (let i = 0; i < 3; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= tolerance, what + ": got " + actual + ", expected about " + expected);
  }
}

// ---- events and pixels ----

test("only picture changes count as canvas changes", function () {
  assert.strictEqual(captureLib.isPictureChange({ id: 1, layers: [{ id: 3, pixels: true }] }), true);
  assert.strictEqual(captureLib.isPictureChange({ id: 1, layers: [{ id: 3, visible: false }] }), true);
  assert.strictEqual(captureLib.isPictureChange({ id: 1, size: { width: 5 } }), true);
  assert.strictEqual(captureLib.isPictureChange({ id: 1, layers: [{ id: 3, selected: true }] }), false);
  assert.strictEqual(captureLib.isPictureChange({ id: 1, selection: [1, 2] }), false);
  assert.strictEqual(captureLib.isPictureChange({ id: 1, metaDataOnly: true, layers: [{ id: 3, pixels: true }] }), false);
  assert.strictEqual(captureLib.isPictureChange({ id: 1, active: true }), false);
});

test("hidden layers, and everything in a hidden group, are left out of the picture", function () {
  const spec = captureLib.documentLayerSpec({ layers: [
    { index: 6, visible: true, type: "layer" },
    { index: 5, visible: false, type: "layerSection", layers: [{ index: 4, visible: true }, { index: 3, visible: true }] },
    { index: 2, visible: false },
    { index: 1, visible: true, type: "layerSection", layers: [{ index: 0, visible: false }] }
  ] });
  assert.deepStrictEqual(spec, { firstLayerIndex: 0, lastLayerIndex: 6, hidden: [5, 4, 3, 2, 0] });
});

test("a cropped pixmap is padded back to the full canvas", function () {
  // Bounds reported before scaling (pixmap is half size).
  const padding = captureLib.placePixmap({ width: 50, height: 20, bounds: { left: 100, top: 40, right: 200, bottom: 80 } }, 0.5, { width: 200, height: 100 });
  assert.deepStrictEqual(padding, { left: 50, top: 20, right: 100, bottom: 60 });
  // Bounds reported after scaling.
  const scaled = captureLib.placePixmap({ width: 50, height: 20, bounds: { left: 50, top: 20, right: 100, bottom: 40 } }, 0.5, { width: 200, height: 100 });
  assert.deepStrictEqual(scaled, { left: 50, top: 20, right: 100, bottom: 60 });
});

test("transparent pixels and padding read as white, like the saved JPEG", function () {
  // ARGB: one transparent pixel, one opaque black pixel.
  const pixmap = { width: 2, height: 1, channelCount: 4, pixels: new Buffer([0, 0, 0, 0, 255, 0, 0, 0]) };
  const gray = captureLib.pixmapGray(pixmap, { left: 1, top: 0, right: 0, bottom: 0 });
  assert.strictEqual(gray(0, 0), 255000); // padding
  assert.strictEqual(gray(1, 0), 255000); // transparent
  assert.strictEqual(gray(2, 0), 0); // black
});

// ---- disk ----

test("sessions save frames, hold the newest duplicate, and delete", function () {
  const root = tempDir();
  const store = storeLib.createSessionStore({ lib: lib, root: root });
  const write = function (bytes) { return function (file) { fs.writeFileSync(file, new Buffer(bytes)); }; };
  let session = null;
  return store.openSession("s1", "Doc", 5).then(function (opened) {
    session = opened;
    assert.strictEqual(session.resumed, false);
    return store.saveFrame(session, write([1, 2, 3]), { docWidth: 10, docHeight: 10, timestamp: 1, historyMarker: 1, signature: "aa" });
  }).then(function (entry) {
    assert.strictEqual(entry.file, "000001.jpg");
    assert.strictEqual(entry.bytes, 3);
    return store.savePendingLast(session, write([1]), { docWidth: 10, docHeight: 10, timestamp: 2, historyMarker: 2, signature: "aa" });
  }).then(function () {
    assert.ok(fs.existsSync(path.join(root, "sessions", "Doc (s1)", "frames", "pending-last.jpg")));
    assert.ok(!fs.existsSync(path.join(root, "sessions", "Doc (s1)", "frames", "000001.jpg.part")));
    return store.readSession("s1");
  }).then(function (read) {
    assert.strictEqual(read.manifest.frames.length, 1);
    assert.ok(read.manifest.pendingLast);
    return store.openSession("s1", "Doc", 9);
  }).then(function (reopened) {
    assert.strictEqual(reopened.resumed, true);
    return store.rememberPath("C:\\a.psd", "s1");
  }).then(function () {
    return store.findSessionIdByPath("C:\\a.psd");
  }).then(function (found) {
    assert.strictEqual(found, "s1");
    return store.deleteFrames(session);
  }).then(function () {
    assert.deepStrictEqual(fs.readdirSync(path.join(root, "sessions", "Doc (s1)", "frames")), []);
    assert.strictEqual(session.manifest.frames.length, 0);
  });
});

test("session folders are named and found the way the UXP plugin does it", function () {
  const root = tempDir();
  const store = storeLib.createSessionStore({ lib: lib, root: root });
  return store.openSession("snew-1", "My Painting.psd", 1).then(function (session) {
    assert.strictEqual(path.basename(session.dir), "My Painting (snew-1)");
    // The UXP plugin renames it after the document was renamed: still found, by its ID.
    fs.renameSync(session.dir, path.join(root, "sessions", "Renamed (snew-1)"));
    const fresh = storeLib.createSessionStore({ lib: lib, root: root });
    return fresh.readSession("snew-1").then(function (found) {
      assert.ok(found, "renamed folder not found");
      assert.strictEqual(path.basename(found.dir), "Renamed (snew-1)");
      // An old folder named by the ID alone is found, and takes its file's name when opened.
      storeLib.ensureFolder(path.join(root, "sessions", "sold-2", "frames"));
      fs.writeFileSync(path.join(root, "sessions", "sold-2", "manifest.json"), lib.serializeManifest(lib.createManifest("sold-2", "Old", 1)));
      return fresh.readSession("sold-2").then(function (read) {
        assert.strictEqual(path.basename(read.dir), "sold-2");
        return fresh.openSession("sold-2", "Old.psd", 2);
      });
    }).then(function (old) {
      assert.strictEqual(path.basename(old.dir), "Old (sold-2)");
      assert.strictEqual(old.resumed, true);
      return fresh.readSession("snone-3");
    }).then(function (missing) {
      assert.strictEqual(missing, null);
    });
  });
});

test("a session folder follows its file's name, unless the Library named it, and not during export", function () {
  const root = tempDir();
  const store = storeLib.createSessionStore({ lib: lib, root: root });
  let session = null;
  const base = function () { return path.basename(session.dir); };
  return store.openSession("s5", "First.psd", 1).then(function (opened) {
    session = opened;
    return store.adoptName(session, "Second.psd");
  }).then(function (renamed) {
    assert.strictEqual(renamed, true);
    assert.strictEqual(base(), "Second (s5)");
    assert.strictEqual(session.manifest.documentName, "Second.psd");
    store.pauseRenames(true);
    return store.adoptName(session, "Third.psd");
  }).then(function (renamed) {
    assert.strictEqual(renamed, false);
    assert.strictEqual(base(), "Second (s5)");
    store.pauseRenames(false);
    return store.renameSession("s5", "  My   timelapse ");
  }).then(function (named) {
    assert.strictEqual(named.folderMatches, true);
    assert.strictEqual(path.basename(named.dir), "My timelapse (s5)");
    // The old session object follows the folder, and a file rename no longer moves it.
    return store.readSession("s5");
  }).then(function (read) {
    assert.strictEqual(read.manifest.title, "My timelapse");
    return store.adoptName(read, "Fourth.psd").then(function () { return read; });
  }).then(function (read) {
    assert.strictEqual(path.basename(read.dir), "My timelapse (s5)");
    // An empty name goes back to following the file.
    return store.renameSession("s5", "");
  }).then(function (named) {
    assert.strictEqual(path.basename(named.dir), "Fourth (s5)");
    assert.strictEqual(named.manifest.title, undefined);
  });
});

test("the Library lists, deletes frames of, and deletes sessions", function () {
  const root = tempDir();
  const store = storeLib.createSessionStore({ lib: lib, root: root });
  const write = function (file) { fs.writeFileSync(file, new Buffer([0xff, 0xd8, 0xff, 0xd9])); };
  const libraryLib = require(path.join(pluginDir, "lib", "library.js"));
  let older = null;
  return store.openSession("sa", "Older.psd", 1).then(function (session) {
    older = session;
    return store.saveFrame(session, write, { docWidth: 1, docHeight: 1, timestamp: 10, historyMarker: 1, signature: null });
  }).then(function () {
    return store.rememberPath("C:\\gone\\Older.psd", "sa");
  }).then(function () {
    return store.openSession("sb", "Newer.psd", 2);
  }).then(function (session) {
    return store.saveFrame(session, write, { docWidth: 1, docHeight: 1, timestamp: 20, historyMarker: 1, signature: null });
  }).then(function () {
    fs.writeFileSync(path.join(older.dir, "notes.txt"), "mine");
    return Promise.all([store.listSessions(), store.pathsBySession()]);
  }).then(function (results) {
    const rows = libraryLib.buildLibrary({ lib: lib, sessions: results[0], pathsBySession: results[1], fileExists: function () { return false; } });
    assert.deepStrictEqual(rows.map(function (row) { return row.name; }), ["Newer.psd", "Older.psd"]);
    assert.strictEqual(rows[1].documentMissing, true);
    assert.strictEqual(rows[0].documentMissing, false);
    assert.ok(/000001\.jpg$/.test(rows[0].lastFramePath));
    return store.deleteFrames(older);
  }).then(function () {
    assert.strictEqual(older.manifest.frames.length, 0);
    return store.deleteSession("sa");
  }).then(function () {
    // Its own files are gone; someone else's note and the folder holding it stay.
    assert.deepStrictEqual(fs.readdirSync(older.dir), ["notes.txt"]);
    return Promise.all([store.readSession("sa"), store.pathsBySession()]);
  }).then(function (results) {
    assert.strictEqual(results[0], null);
    assert.deepStrictEqual(results[1], {});
    return store.deleteSession("sb");
  }).then(function () {
    assert.deepStrictEqual(fs.readdirSync(path.join(root, "sessions")), ["Older (sa)"]);
  });
});

test("a failed frame write leaves no frame and no manifest entry", function () {
  const store = storeLib.createSessionStore({ lib: lib, root: tempDir() });
  let session = null;
  return store.openSession("s2", "Doc", 1).then(function (opened) {
    session = opened;
    return store.saveFrame(session, function () { throw new Error("disk full"); }, { docWidth: 1, docHeight: 1 });
  }).then(function () {
    throw new Error("should have failed");
  }, function (error) {
    assert.strictEqual(error.message, "disk full");
    assert.strictEqual(session.manifest.frames.length, 0);
  });
});

test("settings keep only known keys and survive a damaged file", function () {
  const dir = tempDir();
  const file = path.join(dir, "settings.json");
  fs.writeFileSync(file, "{broken");
  const settings = storeLib.createSettingsStore(file, ["mode", "activeOnly"]);
  return settings.load().then(function (values) {
    assert.deepStrictEqual(values, {});
    return settings.save({ mode: "both", activeOnly: false, other: "x", fps: 3 });
  }).then(function () {
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, "utf8")), { mode: "both", activeOnly: false });
  });
});

// ---- capture ----

function fakeGenerator(options) {
  const saved = [];
  let color = options.color || [255, 200, 0, 0];
  let layers = [{ index: 0, visible: true }];
  return {
    saved: saved,
    infoCalls: 0,
    layerSpecs: [],
    setColor: function (argb) { color = argb; },
    setLayers: function (list) { layers = list; },
    linkCalls: [],
    evaluateJSXFile: function (file, params) {
      this.linkCalls.push(params);
      if (options.noAnswer && options.noAnswer(this.linkCalls.length)) return new Promise(function () {});
      const wrote = Boolean(params.writePaintedMs) && !options.fileSaved;
      const answer = JSON.stringify({ name: "Painting.psd", path: "C:\\art\\Painting.psd", sessionId: options.xmpId || "", written: params.writeSessionId, paintedMs: options.paintedMs || "", paintedEstimated: options.paintedEstimated || "", paintWritten: wrote ? "true" : "", error: options.linkError || "" });
      if (wrote) {
        options.paintedMs = params.writePaintedMs;
        if (params.writePaintedEstimated) options.paintedEstimated = "true";
      }
      return Promise.resolve(answer);
    },
    getDocumentInfo: function () {
      this.infoCalls += 1;
      return Promise.resolve({ id: 7, bounds: { top: 0, left: 0, right: options.width || 400, bottom: options.height || 200 }, layers: layers });
    },
    getPixmap: function (id, layerSpec, settings) {
      this.layerSpecs.push(layerSpec);
      const width = Math.round((options.width || 400) * settings.scaleX);
      const height = Math.round((options.height || 200) * settings.scaleY);
      const pixels = new Buffer(width * height * 4);
      for (let i = 0; i < pixels.length; i += 4) {
        pixels[i] = color[0];
        pixels[i + 1] = color[1];
        pixels[i + 2] = color[2];
        pixels[i + 3] = color[3];
      }
      return Promise.resolve({ width: width, height: height, channelCount: 4, pixels: pixels, bounds: { left: 0, top: 0, right: width, bottom: height } });
    },
    savePixmap: function (pixmap, file, settings) {
      saved.push({ file: file, settings: settings });
      fs.writeFileSync(file, new Buffer([0xff, 0xd8, 0xff, 0xd9]));
      return Promise.resolve(file);
    }
  };
}

function captureSetup(options) {
  const root = tempDir();
  const generator = fakeGenerator(options || {});
  const store = storeLib.createSessionStore({ lib: lib, root: root });
  const states = storeLib.createRecordingStates(path.join(root, "recording-states.json"));
  const link = linkLib.createDocumentLink({ generator: generator, store: store, createSessionId: function () { return "snew-1"; } });
  let clock = 100000;
  const controller = captureLib.createCaptureController({ generator: generator, lib: lib, store: store, link: link, recordingStates: states, stepTimeoutMs: options && options.stepTimeoutMs, now: function () { return clock; } });
  controller.setSettings({ mode: "history", historyCount: 1, idleSeconds: 30, settleSeconds: 1, resolution: "720" });
  controller.onCurrentDocumentChanged(7);
  const setup = {
    generator: generator,
    controller: controller,
    root: root,
    store: store,
    pending: Promise.resolve(),
    advance: function (ms) { clock += ms; },
    // A stroke ends. The controller isn't started in these tests (no real timer), so the check
    // that the event would start is run here, after any painting time write the event started
    // (a started controller does the same).
    paint: function (event) {
      controller.onImageChanged(event || { id: 7, layers: [{ id: 1, pixels: true }] });
      setup.pending = setup.pending.then(function () { return controller.waitUntilIdle(); }).then(function () { return controller.check(); });
    }
  };
  return setup;
}

// Seconds passing with the pen up: the timer's checks, which never capture.
function ticks(setup, count) {
  let chain = setup.pending;
  for (let i = 0; i < count; i += 1) {
    chain = chain.then(function () {
      setup.advance(1000);
      return setup.controller.check({ timer: true });
    });
  }
  return chain;
}

test("a file is left alone until its picture changes, then recorded", function () {
  const setup = captureSetup();
  return ticks(setup, 3).then(function () {
    assert.strictEqual(setup.generator.saved.length, 0);
    assert.strictEqual(setup.controller.diagnostics.lastReason, "waiting for a change");
    setup.paint();
    return ticks(setup, 3);
  }).then(function () {
    const summary = setup.controller.summary();
    assert.strictEqual(setup.generator.saved.length, 1, setup.controller.diagnostics.lastError);
    assert.strictEqual(summary.frames, 1);
    assert.strictEqual(summary.sessionId, "snew-1");
    assert.strictEqual(summary.method, "XMP");
    // The capture is scaled to the chosen resolution's long edge (720p: 1280), never up.
    assert.deepStrictEqual(setup.generator.saved[0].settings.padding, { left: 0, top: 0, right: 0, bottom: 0 });
    assert.strictEqual(setup.generator.saved[0].settings.format, "jpg");
  });
});

test("an unchanged picture is held as the pending last frame, not added", function () {
  const setup = captureSetup();
  setup.paint();
  return ticks(setup, 3).then(function () {
    setup.paint();
    return ticks(setup, 3);
  }).then(function () {
    const summary = setup.controller.summary();
    assert.strictEqual(summary.frames, 1);
    assert.strictEqual(summary.duplicates, 1);
    assert.strictEqual(summary.exportableFrames, 2);
    setup.generator.setColor([255, 0, 0, 255]);
    setup.paint();
    return ticks(setup, 3);
  }).then(function () {
    assert.strictEqual(setup.controller.summary().frames, 2);
  });
});

test("captures happen as a stroke ends, never on the timer", function () {
  const setup = captureSetup();
  setup.controller.setSettings({ mode: "interval", intervalSeconds: 3, idleSeconds: 30, settleSeconds: 1, maxDeferSeconds: 15 });
  setup.paint();
  return ticks(setup, 1).then(function () {
    assert.strictEqual(setup.controller.summary().frames, 1);
    // A stroke ends before the interval is up: nothing yet.
    setup.generator.setColor([255, 200, 0, 0]);
    setup.paint();
    return ticks(setup, 5);
  }).then(function () {
    // The interval has passed, but the timer can't know the pen is up, so it waits...
    assert.strictEqual(setup.controller.summary().frames, 1);
    assert.strictEqual(setup.controller.diagnostics.lastReason, "due, waiting for a stroke to end");
    // ...for the next stroke to end, and captures straight away, with no settling wait.
    setup.generator.setColor([255, 0, 200, 0]);
    setup.paint();
    return setup.pending;
  }).then(function () {
    assert.strictEqual(setup.controller.summary().frames, 2);
  });
});

test("only events that can change the layer list make the layers be read again", function () {
  const keeps = captureLib.keepsLayerList;
  assert.strictEqual(keeps({ id: 7, layers: [{ id: 1, pixels: true }] }), true);
  assert.strictEqual(keeps({ id: 7, layers: [{ id: 1, pixels: true, bounds: {} }] }), true);
  assert.strictEqual(keeps({ id: 7, metaDataOnly: true }), true);
  assert.strictEqual(keeps({ id: 7, layers: [{ id: 1, visible: false }] }), false);
  assert.strictEqual(keeps({ id: 7, layers: [{ id: 2, added: true, index: 3 }] }), false);
  assert.strictEqual(keeps({ id: 7, layers: [{ id: 1, index: 0 }] }), false);
  assert.strictEqual(keeps({ id: 7, size: {} }), false);
  assert.strictEqual(keeps({ id: 7 }), false);
});

test("strokes reuse the layer list; showing or hiding a layer reads it again", function () {
  const setup = captureSetup();
  const colors = [[255, 10, 0, 0], [255, 20, 0, 0], [255, 30, 0, 0], [255, 40, 0, 0], [255, 50, 0, 0]];
  function stroke(i, event) {
    setup.generator.setColor(colors[i]);
    setup.advance(1000);
    setup.paint(event);
    return setup.pending;
  }
  return stroke(0).then(function () { return stroke(1); }).then(function () { return stroke(2); }).then(function () {
    assert.strictEqual(setup.controller.summary().frames, 3, setup.controller.diagnostics.lastError);
    assert.strictEqual(setup.generator.infoCalls, 1);
    assert.strictEqual(setup.controller.diagnostics.layerInfoReused, 2);
    // A layer is added and the old one hidden.
    setup.generator.setLayers([{ index: 1, visible: true }, { index: 0, visible: false }]);
    return stroke(3, { id: 7, layers: [{ id: 2, added: true, index: 1, pixels: true }, { id: 1, visible: false }] });
  }).then(function () {
    assert.strictEqual(setup.generator.infoCalls, 2);
    const spec = setup.generator.layerSpecs[setup.generator.layerSpecs.length - 1];
    assert.deepStrictEqual(spec, { firstLayerIndex: 0, lastLayerIndex: 1, hidden: [0] });
    // After a minute the list is read again even if no event said so.
    setup.advance(61000);
    return stroke(4);
  }).then(function () {
    assert.strictEqual(setup.generator.infoCalls, 3);
  });
});

test("while running, an event starts a capture, even one that arrives during another check", function () {
  const setup = captureSetup();
  // start() runs a timer check at once, so this event arrives while it is busy.
  setup.controller.start();
  setup.controller.onImageChanged({ id: 7, layers: [{ id: 1, pixels: true }] });
  return setup.controller.waitUntilIdle().then(function () {
    setup.controller.pause();
    assert.strictEqual(setup.controller.summary().frames, 1, setup.controller.diagnostics.lastError);
  }, function (error) {
    setup.controller.pause();
    throw error;
  });
});

test("turning recording off for a file stops capture and is remembered", function () {
  const setup = captureSetup();
  setup.paint();
  return ticks(setup, 2).then(function () {
    setup.controller.setActiveRecording(false);
    setup.generator.setColor([255, 0, 0, 255]);
    setup.paint();
    return ticks(setup, 3);
  }).then(function () {
    // The choice is saved in the background.
    return new Promise(function (resolve) { setTimeout(resolve, 200); });
  }).then(function () {
    assert.strictEqual(setup.controller.summary().frames, 1);
    assert.strictEqual(setup.controller.summary().recording, false);
    const saved = JSON.parse(fs.readFileSync(path.join(setup.root, "recording-states.json"), "utf8"));
    assert.strictEqual(saved["snew-1"], false);
  });
});

test("a file already stamped by the UXP plugin resumes its session", function () {
  const setup = captureSetup({ xmpId: "suxp-123" });
  const sessionDir = path.join(setup.root, "sessions", "suxp-123");
  storeLib.ensureFolder(path.join(sessionDir, "frames"));
  const existing = lib.createManifest("suxp-123", "Painting", 1);
  lib.appendFrame(existing, { docWidth: 400, docHeight: 200, timestamp: 1, historyMarker: 9, signature: null, bytes: 4 });
  fs.writeFileSync(path.join(sessionDir, "manifest.json"), lib.serializeManifest(existing));
  setup.paint();
  return ticks(setup, 3).then(function () {
    const summary = setup.controller.summary();
    assert.strictEqual(summary.sessionId, "suxp-123");
    assert.strictEqual(summary.frames, 2);
    // The old ID-only folder takes the file's name, as the UXP plugin does.
    assert.ok(fs.existsSync(path.join(setup.root, "sessions", "Painting (suxp-123)", "frames", "000002.jpg")));
    assert.ok(!fs.existsSync(sessionDir));
  });
});

// ---- server ----

function post(port, body) {
  return new Promise(function (resolve, reject) {
    const request = http.request({ host: "127.0.0.1", port: port, method: "POST", path: "/rpc", headers: { "Content-Type": "text/plain" } }, function (response) {
      let text = "";
      response.on("data", function (chunk) { text += chunk; });
      response.on("end", function () { resolve({ status: response.statusCode, body: JSON.parse(text) }); });
    });
    request.on("error", reject);
    request.end(JSON.stringify(body));
  });
}

test("the server answers with the token and refuses without it", function () {
  const dataRoot = tempDir();
  let started = null;
  return serverLib.startServer({ handlers: { add: function (args) { return args.a + args.b; }, fail: function () { throw new Error("nope"); } }, dataRoot: dataRoot, photoshopVersion: "18.0.0", pluginVersion: "0.1.0" })
    .then(function (server) {
      started = server;
      const info = JSON.parse(fs.readFileSync(serverLib.discoveryFile(dataRoot, "18.0.0"), "utf8"));
      assert.strictEqual(info.port, server.port);
      return Promise.all([
        post(info.port, { token: info.token, cmd: "add", args: { a: 2, b: 3 } }),
        post(info.port, { token: "wrong", cmd: "add", args: {} }),
        post(info.port, { token: info.token, cmd: "fail" }),
        post(info.port, { token: info.token, cmd: "missing" })
      ]);
    }).then(function (replies) {
      assert.deepStrictEqual(replies[0].body, { ok: true, value: 5 });
      assert.strictEqual(replies[1].status, 403);
      assert.deepStrictEqual(replies[2].body, { ok: false, error: "nope" });
      assert.strictEqual(replies[3].status, 400);
      started.close();
      assert.ok(!fs.existsSync(serverLib.discoveryFile(dataRoot, "18.0.0")));
    });
});

// ---- export ----

const canExport = hasTool("ffmpeg") && hasTool("ffprobe");

function exportSession(frames) {
  const root = tempDir();
  const dir = path.join(root, "sessions", "sx");
  storeLib.ensureFolder(path.join(dir, "frames"));
  const manifest = lib.createManifest("sx", "Doc", 1);
  frames.forEach(function (frame) {
    const entry = lib.appendFrame(manifest, { docWidth: frame.width, docHeight: frame.height, timestamp: 1, historyMarker: 1, signature: null, bytes: 1 });
    if (frame.broken) fs.writeFileSync(path.join(dir, "frames", entry.file), "not a jpeg");
    else makeJpeg(path.join(dir, "frames", entry.file), frame.width, frame.height, frame.color);
  });
  return { root: root, session: { sessionId: "sx", dir: dir, manifest: manifest } };
}

test("export: frame count, size, fade and hold match the plan", function () {
  if (!canExport) return "skipped (no ffmpeg/ffprobe)";
  const setup = exportSession([
    { width: 400, height: 200, color: "red" },
    { width: 400, height: 200, color: "blue" },
    { width: 400, height: 200, color: "lime" }
  ]);
  const exporter = exporterLib.createExporter({ lib: lib, pluginDir: exporterHome() });
  const out = path.join(setup.root, "out.mp4");
  const settings = { resolution: "360", fps: "10", fadeSeconds: "0.5", holdSeconds: "1", lengthMode: "fps", anchor: "center", background: "#000000" };
  const expected = lib.buildPlan(3, lib.normalizeExportSettings(settings, lib.ANCHORS));
  return exporter.start(setup.session, settings, out).then(function () {
    const info = probeFrames(out);
    assert.strictEqual(Number(info.nb_read_frames), expected.totalCount);
    assert.strictEqual(info.width, 640);
    assert.strictEqual(info.height, 320);
    assert.strictEqual(info.r_frame_rate, "10/1");
    near(pixelAt(out, 0, 320, 160), [255, 0, 0], 40, "first frame is red");
    near(pixelAt(out, 1, 320, 160), [0, 0, 255], 40, "second frame is blue");
    // The fade's first step is 1/5 of the way from blue to green.
    near(pixelAt(out, 2, 320, 160), [0, 51, 204], 40, "fade step 1");
    near(pixelAt(out, expected.totalCount - 1, 320, 160), [0, 255, 0], 40, "last frame is green");
    assert.ok(!fs.existsSync(out + ".partial"));
    // Standard limited-range BT.709, tagged in the H.264 stream.
    const colour = JSON.parse(run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries",
      "stream=pix_fmt,color_range,color_space,color_transfer,color_primaries", "-of", "json", out])).streams[0];
    assert.deepStrictEqual(colour, { pix_fmt: "yuv420p", color_range: "tv", color_space: "bt709", color_transfer: "bt709", color_primaries: "bt709" });
    // The final hold starts on a keyframe.
    const holdStart = expected.totalCount - expected.holdCount;
    const keyframes = run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "frame=key_frame", "-of", "csv=p=0", out])
      .trim().split(/\s+/);
    assert.strictEqual(keyframes[holdStart], "1", "keyframe at frame " + holdStart);
  });
});

test("export: smaller canvases are placed by the anchor on the background", function () {
  if (!canExport) return "skipped (no ffmpeg/ffprobe)";
  const setup = exportSession([
    { width: 400, height: 200, color: "red" },
    { width: 200, height: 200, color: "blue" }
  ]);
  const exporter = exporterLib.createExporter({ lib: lib, pluginDir: exporterHome() });
  const out = path.join(setup.root, "anchor.mp4");
  const settings = { resolution: "360", fps: "10", fadeSeconds: "0", holdSeconds: "0", anchor: "left", background: "#ffffff" };
  return exporter.start(setup.session, settings, out).then(function () {
    assert.strictEqual(Number(probeFrames(out).nb_read_frames), 2);
    near(pixelAt(out, 1, 100, 160), [0, 0, 255], 40, "square frame sits on the left");
    near(pixelAt(out, 1, 540, 160), [255, 255, 255], 40, "background fills the right");
  });
});

test("export: a damaged frame is left out, and a single frame still exports", function () {
  if (!canExport) return "skipped (no ffmpeg/ffprobe)";
  const setup = exportSession([
    { width: 300, height: 300, color: "red" },
    { width: 300, height: 300, broken: true }
  ]);
  const exporter = exporterLib.createExporter({ lib: lib, pluginDir: exporterHome() });
  const out = path.join(setup.root, "single.mp4");
  const settings = { resolution: "360", fps: "5", fadeSeconds: "1", holdSeconds: "2" };
  return exporter.start(setup.session, settings, out).then(function () {
    // One usable frame: no fade, 1 frame plus a 2-second hold at 5 fps.
    assert.strictEqual(Number(probeFrames(out).nb_read_frames), 11);
  });
});

test("export: set total duration drops frames to fit", function () {
  if (!canExport) return "skipped (no ffmpeg/ffprobe)";
  const frames = [];
  for (let i = 0; i < 30; i += 1) frames.push({ width: 200, height: 100, color: i % 2 ? "red" : "blue" });
  const setup = exportSession(frames);
  const exporter = exporterLib.createExporter({ lib: lib, pluginDir: exporterHome() });
  const out = path.join(setup.root, "duration.mp4");
  const settings = { resolution: "360", fps: "10", lengthMode: "duration", targetSeconds: "2", fadeSeconds: "0.3", holdSeconds: "0.5" };
  const expected = lib.buildPlan(30, lib.normalizeExportSettings(settings, lib.ANCHORS));
  return exporter.start(setup.session, settings, out).then(function () {
    assert.strictEqual(Number(probeFrames(out).nb_read_frames), expected.totalCount);
    assert.strictEqual(expected.totalCount, 20);
  });
});

test("export pictures: numbered with no gaps, plus the command", function () {
  if (!canExport) return "skipped (no ffmpeg/ffprobe)";
  const setup = exportSession([
    { width: 100, height: 100, color: "red" },
    { width: 100, height: 100, broken: true },
    { width: 100, height: 100, color: "blue" }
  ]);
  const exporter = exporterLib.createExporter({ lib: lib, pluginDir: exporterHome() });
  const folder = path.join(setup.root, "pictures");
  const result = exporter.exportImages(setup.session, { resolution: "360" }, folder);
  assert.strictEqual(result.count, 2);
  const names = fs.readdirSync(folder).sort();
  assert.ok(names.indexOf("000001.jpg") !== -1 && names.indexOf("000002.jpg") !== -1 && names.indexOf("000003.jpg") === -1);
  assert.ok(names.indexOf("ffmpeg-command.txt") !== -1);
});

test("export: cancelling stops ffmpeg and removes the partial file", function () {
  if (!canExport) return "skipped (no ffmpeg/ffprobe)";
  const setup = exportSession([{ width: 400, height: 200, color: "red" }]);
  const exporter = exporterLib.createExporter({ lib: lib, pluginDir: exporterHome() });
  const out = path.join(setup.root, "cancel.mp4");
  // A long hold, so there is time to cancel.
  const promise = exporter.start(setup.session, { resolution: "1440", fps: "60", holdSeconds: "600" }, out);
  setTimeout(function () { exporter.cancel(); }, 500);
  return promise.then(function () {
    throw new Error("should have been cancelled");
  }, function (error) {
    assert.strictEqual(error.message, "Export cancelled.");
    assert.ok(!fs.existsSync(out));
    assert.ok(!fs.existsSync(out + ".partial"));
  });
});

// ---- painting time ----

// Lets every promise that is ready finish.
function settle() {
  return new Promise(function (resolve) { setTimeout(resolve, 5); });
}

// Each step is [seconds to wait, whether a stroke ends then]. Runs the painting timer every second.
function paintSteps(setup, steps) {
  return steps.reduce(function (chain, step) {
    return chain.then(function () {
      let seconds = Promise.resolve();
      for (let i = 0; i < step[0]; i += 1) {
        seconds = seconds.then(function () {
          setup.advance(1000);
          setup.controller.onCurrentDocumentChanged(7);
        });
      }
      return seconds.then(function () {
        if (step[1]) setup.controller.onImageChanged({ id: 7, layers: [{ id: 1, pixels: true }] });
      }).then(settle);
    });
  }, setup.controller.check({ timer: true }).then(function () {
    setup.controller.onCurrentDocumentChanged(7);
  }).then(settle));
}

function paintWrites(setup) {
  return setup.generator.linkCalls.filter(function (params) { return params.writePaintedMs; }).map(function (params) { return params.writePaintedMs; });
}

test("painting time counts with recording off, stops after 15 seconds, and is written to the file", function () {
  const setup = captureSetup({});
  setup.controller.setSettings({ recordByDefault: false });
  return paintSteps(setup, [[1, true], [10, true], [50, false]]).then(function () {
    assert.deepStrictEqual(setup.controller.painting.timeFor(7), { ms: 25000, estimated: false });
    assert.deepStrictEqual(paintWrites(setup), ["25000"]);
    assert.strictEqual(setup.controller.summary().frames, 0);
    assert.strictEqual(setup.controller.summary().paintedText, "0m");
  });
});

test("painting time adds to what the file has, and is written each minute after a stroke", function () {
  const setup = captureSetup({ paintedMs: "600000", paintedEstimated: "true" });
  const steps = [];
  for (let i = 0; i < 8; i += 1) steps.push([10, true]);
  return paintSteps(setup, steps).then(function () {
    assert.deepStrictEqual(setup.controller.painting.timeFor(7), { ms: 670000, estimated: true });
    assert.deepStrictEqual(paintWrites(setup), ["660000"]);
    assert.strictEqual(setup.controller.summary().paintedText, "about 11m");
  });
});

test("painting time: a saved file is asked once, and an unreadable one is never written", function () {
  const saved = captureSetup({ fileSaved: true });
  const broken = captureSetup({ linkError: "no XMP" });
  return paintSteps(saved, [[1, true], [60, false], [30, false]]).then(function () {
    assert.strictEqual(paintWrites(saved).length, 1);
    return paintSteps(broken, [[1, true], [60, false]]);
  }).then(function () {
    assert.deepStrictEqual(paintWrites(broken), []);
    assert.strictEqual(broken.controller.painting.timeFor(7), null);
    assert.strictEqual(broken.controller.summary().paintedText, "-");
  });
});

test("a stroke that starts a painting time write is still captured", function () {
  const setup = captureSetup({});
  setup.controller.setSettings({ mode: "history", historyCount: 1, idleSeconds: 1000, resolution: "720" });
  setup.controller.start();
  const stroke = function (red) {
    setup.generator.setColor([255, red, 0, 0]);
    setup.controller.onImageChanged({ id: 7, layers: [{ id: 1, pixels: true }] });
    return settle().then(function () { return setup.controller.waitUntilIdle(); });
  };
  return settle().then(function () { setup.controller.onCurrentDocumentChanged(7); return settle(); })
    .then(function () { return stroke(10); })
    .then(function () { setup.advance(61000); return stroke(90); })
    .then(function () {
      setup.controller.pause();
      assert.strictEqual(paintWrites(setup).length, 1);
      assert.strictEqual(setup.controller.summary().frames, 2, setup.controller.diagnostics.lastError);
    });
});

test("painting time: a failed lookup is tried again after a minute", function () {
  const options = { linkError: "busy" };
  const setup = captureSetup(options);
  setup.controller.setSettings({ recordByDefault: false });
  return paintSteps(setup, [[1, true], [20, false]]).then(function () {
    assert.strictEqual(setup.controller.painting.timeFor(7), null);
    options.linkError = "";
    return setup.controller.check({ timer: true });
  }).then(function () {
    assert.strictEqual(setup.controller.painting.timeFor(7), null);
    setup.advance(60000);
    return setup.controller.check({ timer: true });
  }).then(function () { return paintSteps(setup, [[2, false]]); }).then(function () {
    assert.deepStrictEqual(setup.controller.painting.timeFor(7), { ms: 15000, estimated: false });
    assert.deepStrictEqual(paintWrites(setup), ["15000"]);
  });
});

test("painting time: a read that never answers is given up on, and tried again", function () {
  // The first call is the session lookup, the second the painting time.
  const setup = captureSetup({ stepTimeoutMs: 20, noAnswer: function (call) { return call === 2; } });
  setup.controller.setSettings({ recordByDefault: false });
  return paintSteps(setup, [[1, true]]).then(function () {
    return new Promise(function (resolve) { setTimeout(resolve, 60); });
  }).then(function () {
    assert.ok(/did not finish/.test(setup.controller.painting.diagnostics.lastError));
    return paintSteps(setup, [[10, false], [10, false]]);
  }).then(function () {
    assert.deepStrictEqual(paintWrites(setup), ["15000"]);
  });
});

test("painting time: an unplugged frames drive is not taken for a deleted timelapse", function () {
  const setup = captureSetup({ xmpId: "sold-1" });
  setup.controller.setSettings({ recordByDefault: false });
  const folder = path.join(setup.root, "drive");
  setup.store.setRoot(folder);
  return paintSteps(setup, [[1, true], [20, false]]).then(function () {
    assert.strictEqual(setup.controller.painting.timeFor(7), null);
    assert.deepStrictEqual(paintWrites(setup), []);
    fs.mkdirSync(folder);
    setup.advance(60000);
    return setup.controller.check({ timer: true });
  }).then(function () { return paintSteps(setup, [[2, false]]); }).then(function () {
    assert.deepStrictEqual(paintWrites(setup), ["15000"]);
  });
});

test("painting time: opening a file counts nothing and writes nothing", function () {
  const setup = captureSetup({});
  return paintSteps(setup, [[90, false]]).then(function () {
    assert.deepStrictEqual(setup.controller.painting.timeFor(7), { ms: 0, estimated: false });
    assert.deepStrictEqual(paintWrites(setup), []);
  });
});

// With the real timers: in CC 2017's Node both fire before any promise runs, so capture always
// looks busy to the painting timer.
test("painting time: the last write happens while capture's own timer is running", function () {
  const setup = captureSetup({});
  setup.controller.setSettings({ recordByDefault: false });
  setup.controller.start();
  setup.controller.startPainting();
  const wait = function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };
  return wait(1200).then(function () {
    setup.controller.onCurrentDocumentChanged(7);
    return settle();
  }).then(function () {
    setup.controller.onImageChanged({ id: 7, layers: [{ id: 1, pixels: true }] });
    setup.advance(20000);
    return wait(2500);
  }).then(function () {
    setup.controller.pause();
    setup.controller.painting.stop();
    assert.deepStrictEqual(paintWrites(setup), ["15000"]);
  });
});

test("deleting frames keeps the painting time, saving an estimate", function () {
  const store = storeLib.createSessionStore({ lib: lib, root: tempDir() });
  const write = function (file) { fs.writeFileSync(file, new Buffer([1])); };
  return store.openSession("s1", "Doc", 5).then(function (session) {
    return store.saveFrame(session, write, { docWidth: 1, docHeight: 1, timestamp: 1000, historyMarker: 1 })
      .then(function () { return store.saveFrame(session, write, { docWidth: 1, docHeight: 1, timestamp: 11000, historyMarker: 2 }); })
      .then(function () { return store.deleteFrames(session); });
  }).then(function () { return store.readSession("s1"); }).then(function (session) {
    assert.deepStrictEqual(lib.paintTimeOf(session.manifest), { ms: 10000, estimated: true });
  });
});

// ---- runner ----

let failures = 0;
tests.reduce(function (chain, entry) {
  return chain.then(function () {
    return Promise.resolve().then(entry.fn).then(function (note) {
      console.log("ok   " + entry.name + (note ? " - " + note : ""));
    }, function (error) {
      failures += 1;
      console.log("FAIL " + entry.name + "\n     " + (error && error.stack || error));
    });
  });
}, Promise.resolve()).then(function () {
  console.log(failures ? failures + " failed" : "all passed (" + process.version + ")");
  process.exitCode = failures ? 1 : 0;
});
