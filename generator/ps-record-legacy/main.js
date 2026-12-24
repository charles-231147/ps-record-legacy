// PS Record (legacy) Generator plugin. Photoshop starts it with Generator, so it records with
// the panel closed. It captures frames, keeps sessions, and runs exports; the CEP panel is only
// the controls, and talks to it through lib/server.js.
"use strict";

const path = require("path");
const lib = require("./lib/shared.js");
const storeLib = require("./lib/store.js");
const createDocumentLink = require("./lib/link.js").createDocumentLink;
const createCaptureController = require("./lib/capture.js").createCaptureController;
const createExporter = require("./lib/exporter.js").createExporter;
const startServer = require("./lib/server.js").startServer;
const buildLibrary = require("./lib/library.js").buildLibrary;
const fs = require("fs");
const pluginVersion = require("./package.json").version;

// The same setting names as the UXP plugin.
const SETTING_IDS = [
  "recordByDefault", "mode", "intervalSeconds", "historyCount", "idleSeconds", "activeOnly", "duplicateSensitivity",
  "resolution", "lengthMode", "fps", "targetSeconds", "fadeSeconds", "holdSeconds", "anchor", "background"
];
const STARTUP_RETRY_MS = 5000;

let server = null;

function benchmarkPixmap(generator, documentId, runs, saveTo) {
  if (saveTo) storeLib.ensureFolder(saveTo);
  const capture = require("./lib/capture.js");
  const flags = { compInfo: false, imageInfo: true, layerInfo: true, expandSmartObjects: false, getTextStyles: false, getFullTextStyles: false, selectedLayers: false, getCompLayerSettings: true, getDefaultLayerFX: false };
  return Promise.resolve(generator.getDocumentInfo(documentId, flags)).then(function (info) {
    const width = info.bounds.right - info.bounds.left;
    const height = info.bounds.bottom - info.bounds.top;
    const spec = capture.documentLayerSpec(info);
    const scale = Math.min(1, 1920 / Math.max(width, height));
    const small = Math.min(1, 640 / Math.max(width, height));
    const outW = Math.round(width * scale);
    const outH = Math.round(height * scale);
    const base = function (extra) {
      return Object.assign({ scaleX: scale, scaleY: scale, clipToDocumentBounds: true, convertToWorkingRGBProfile: true }, extra || {});
    };
    const docRect = { left: info.bounds.left, top: info.bounds.top, right: info.bounds.right, bottom: info.bounds.bottom };
    // F_Record's settings: an unscaled input/output rectangle, with maxDimension doing the scaling.
    const fRecordSize = Math.round(Math.max(width, height) * Math.min(1, Math.sqrt(1080 * 1080 * 16 / 9 / (width * height))));
    const variants = [
      { name: "current", settings: base({ interpolationType: "bilinear" }) },
      { name: "F_Record style", settings: { inputRect: docRect, outputRect: docRect, maxDimension: fRecordSize } },
      { name: "F_Record style 1920", settings: { inputRect: docRect, outputRect: docRect, maxDimension: 1920 } },
      { name: "maxDimension only", settings: { maxDimension: 1920, clipToDocumentBounds: true } },
      { name: "F_Record bounds only", settings: { inputRect: docRect, outputRect: docRect, boundsOnly: true } },
      { name: "old default", settings: base() },
      { name: "nearestNeighbor", settings: base({ interpolationType: "nearestNeighbor" }) }
    ];
    const results = [];
    return variants.reduce(function (chain, variant) {
      return chain.then(function () {
        const times = [];
        let size = "";
        let error = "";
        let attempt = Promise.resolve();
        for (let i = 0; i < runs; i += 1) {
          attempt = attempt.then(function () {
            const startedAt = Date.now();
            return Promise.resolve(generator.getPixmap(documentId, spec, variant.settings)).then(function (pixmap) {
              times.push(Date.now() - startedAt);
              if (pixmap && pixmap.width) size = pixmap.width + "x" + pixmap.height;
              // With saveTo, the first result of each is kept as a PNG to compare quality.
              if (saveTo && times.length === 1 && pixmap && pixmap.width) {
                return generator.savePixmap(pixmap, require("path").join(saveTo, variant.name + ".png"), { format: "png", quality: 32, ppi: 72 });
              }
              return null;
            }, function (failure) {
              error = String(failure && failure.message || failure);
            });
          });
        }
        return attempt.then(function () {
          results.push({ name: variant.name, ms: times, size: size, error: error });
        });
      });
    }, Promise.resolve()).then(function () {
      return { document: width + "x" + height, layers: (info.layers || []).length, results: results };
    });
  });
}

function init(generator, config, logger) {
  const log = function (text) { logger.info(text); };
  const dataRoot = storeLib.defaultDataRoot();
  storeLib.ensureFolder(dataRoot);

  const settingsStore = storeLib.createSettingsStore(path.join(dataRoot, "settings.json"), SETTING_IDS.concat(["storageFolder"]));
  const recordingStates = storeLib.createRecordingStates(path.join(dataRoot, "recording-states.json"));
  const store = storeLib.createSessionStore({ lib: lib, root: dataRoot });
  const link = createDocumentLink({ generator: generator, store: store, createSessionId: lib.createSessionId });
  const controller = createCaptureController({ generator: generator, lib: lib, store: store, link: link, recordingStates: recordingStates, log: log });
  const exporter = createExporter({ lib: lib, pluginDir: __dirname, log: log });

  function applySettings() {
    const values = settingsStore.all();
    store.setRoot(values.storageFolder || dataRoot);
    controller.setSettings(values);
  }

  function activeSession() {
    const record = controller.activeRecord();
    if (!record || !record.session) throw new Error("Open a file that has frames first.");
    return record.session;
  }

  function librarySession(sessionId) {
    return store.readSession(String(sessionId || "")).then(function (session) {
      if (!session) throw new Error("This timelapse is no longer in the frames folder.");
      return session;
    });
  }

  // While an export reads frames, capture is paused and no session folder may be renamed.
  function whileExporting(work) {
    if (exporter.status().running) return Promise.reject(new Error("An export is already running."));
    store.pauseRenames(true);
    return withCapturePaused(work).then(function (value) {
      store.pauseRenames(false);
      return value;
    }, function (error) {
      store.pauseRenames(false);
      throw error;
    });
  }

  // Library changes on disk happen with capture paused, then every open file looks its session
  // up again, so none keeps writing a list of frames that no longer exist.
  function libraryChange(work) {
    if (exporter.status().running) return Promise.reject(new Error("Wait for the export to finish."));
    return withCapturePaused(function () {
      return Promise.resolve().then(work).then(function (value) {
        controller.forgetSessions();
        return value;
      }, function (error) {
        controller.forgetSessions();
        throw error;
      });
    });
  }

  // Capture pauses during an export, so the frames can't change underneath it, then carries on.
  function withCapturePaused(work) {
    const wasRunning = controller.isRunning();
    controller.pause();
    const resume = function () { if (wasRunning) controller.start(); };
    return controller.waitUntilIdle().then(work).then(function (value) {
      resume();
      return value;
    }, function (error) {
      resume();
      throw error;
    });
  }

  const handlers = {
    state: function () {
      return {
        pluginVersion: pluginVersion,
        document: controller.summary(),
        diagnostics: controller.diagnostics,
        paintingDiagnostics: controller.painting.diagnostics,
        running: controller.isRunning(),
        exportStatus: exporter.status(),
        settings: settingsStore.all(),
        storageFolder: settingsStore.get("storageFolder") || "",
        defaultStorageFolder: dataRoot
      };
    },
    setSettings: function (args) {
      return settingsStore.save(args.values || {}).then(applySettings);
    },
    setRecording: function (args) {
      controller.setActiveRecording(args.on === true);
    },
    deleteFrames: function () {
      return controller.deleteActiveFrames();
    },
    setStorageFolder: function (args) {
      const folder = args.folder || "";
      return (folder ? store.checkWritable(folder) : Promise.resolve()).then(function () {
        return withCapturePaused(function () {
          return settingsStore.save({ storageFolder: folder }).then(function () {
            applySettings();
            controller.forgetSessions();
          });
        });
      });
    },
    // With sessionId, a timelapse from the Library; without, the file in front.
    export: function (args) {
      if (!args.outputPath) throw new Error("No file was chosen.");
      const found = args.sessionId ? librarySession(args.sessionId) : Promise.resolve(activeSession());
      return found.then(function (session) {
        if (exporter.status().running) throw new Error("An export is already running.");
        // Answers at once; the panel follows progress through `state`.
        whileExporting(function () { return exporter.start(session, settingsStore.all(), args.outputPath); })
          .then(null, function (error) { log("Export failed: " + error.message); });
      });
    },
    exportImages: function (args) {
      if (!args.folder) throw new Error("No folder was chosen.");
      const found = args.sessionId ? librarySession(args.sessionId) : Promise.resolve(activeSession());
      return found.then(function (session) {
        return whileExporting(function () { return exporter.exportImages(session, settingsStore.all(), args.folder); });
      });
    },
    library: function () {
      return Promise.all([store.listSessions(), store.pathsBySession()]).then(function (results) {
        const record = controller.activeRecord();
        const activeSessionId = record && record.session ? record.session.sessionId : "";
        const rows = buildLibrary({ lib: lib, sessions: results[0], pathsBySession: results[1], fileExists: fs.existsSync });
        rows.forEach(function (row) {
          // The open file's own total is newer than the copy saved with its last frame.
          const painted = (row.sessionId === activeSessionId && controller.painting.timeFor(record.id)) || row.painted;
          row.paintedText = lib.formatDuration(painted.ms, painted.estimated);
        });
        return { activeSessionId: activeSessionId, rows: rows };
      });
    },
    libraryRename: function (args) {
      return libraryChange(function () {
        return store.renameSession(String(args.sessionId || ""), args.title || "").then(function (session) {
          return { folderMatches: session.folderMatches };
        });
      });
    },
    libraryDeleteFrames: function (args) {
      return libraryChange(function () {
        return librarySession(args.sessionId).then(function (session) { return store.deleteFrames(session); });
      });
    },
    libraryDelete: function (args) {
      return libraryChange(function () { return store.deleteSession(String(args.sessionId || "")); });
    },
    cancelExport: function () {
      exporter.cancel();
    }
  };
  // Developer only, when Photoshop is started with PSR_LEGACY_DEV=1: times different ways of
  // reading the active canvas, to find the one that holds Photoshop up the least. Capture is
  // paused while it runs. It can write pictures anywhere, so releases leave it off.
  if (process.env.PSR_LEGACY_DEV === "1") {
    handlers.benchmarkPixmap = function (args) {
      const record = controller.activeRecord();
      if (!record) throw new Error("No file open.");
      return withCapturePaused(function () { return benchmarkPixmap(generator, record.id, args.runs || 2, args.saveTo || ""); });
    };
  }

  generator.onPhotoshopEvent("imageChanged", function (event) {
    controller.onImageChanged(event);
  });
  generator.onPhotoshopEvent("currentDocumentChanged", function (id) {
    controller.onCurrentDocumentChanged(id);
  });

  // Photoshop may still be finishing its launch, so each step is retried until it works.
  function startUp() {
    Promise.all([settingsStore.load(), recordingStates.load()])
      .then(function () {
        applySettings();
        return generator.evaluateJSXString("app.version");
      })
      .then(function (version) {
        return startServer({ handlers: handlers, dataRoot: dataRoot, photoshopVersion: String(version), pluginVersion: pluginVersion });
      })
      .then(function (started) {
        server = started;
        log("PS Record (legacy) " + pluginVersion + " listening on port " + started.port);
        controller.start();
        controller.startPainting();
        // Which file is in front at launch. Later changes arrive as currentDocumentChanged.
        return Promise.resolve(generator.getDocumentInfo(undefined, { compInfo: false, imageInfo: false, layerInfo: false, expandSmartObjects: false, getTextStyles: false, selectedLayers: false, getCompLayerSettings: false }))
          .then(function (info) { if (info && typeof info.id === "number") controller.onCurrentDocumentChanged(info.id); }, function () {});
      })
      .then(null, function (error) {
        logger.warn("PS Record (legacy) couldn't start yet: " + (error && error.message || error));
        setTimeout(startUp, STARTUP_RETRY_MS);
      });
  }
  startUp();
  // So the panel doesn't find a stale port after Photoshop quits.
  process.on("exit", close);
}

function close() {
  if (server) server.close();
  server = null;
}

module.exports = { init: init, close: close };
