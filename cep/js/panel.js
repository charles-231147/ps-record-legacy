// PS Record (legacy) panel. Plain ES5: Photoshop CC 2017's panels run Chromium 41.
// The Generator plugin does the recording and exporting; this panel shows its state and sends
// it the controls. It finds the plugin through a discovery file (see jsx/host.jsx psrDiscovery).
(function () {
  "use strict";

  var DEV_TOOLS = true; // Shows the developer section. Set to false for releases.
  var POLL_MS = 1000;
  var REQUEST_TIMEOUT_MS = 4000;
  var SETTING_IDS = [
    "recordByDefault", "mode", "intervalSeconds", "historyCount", "idleSeconds", "activeOnly", "duplicateSensitivity",
    "resolution", "lengthMode", "fps", "targetSeconds", "fadeSeconds", "holdSeconds", "anchor", "background"
  ];
  var GENERATOR_HELP = "PS Record's Generator plugin isn't running, so nothing is being recorded.\n\n"
    + "1. In Photoshop, open Preferences > Plug-ins and tick \"Enable Generator\".\n"
    + "2. Check the ps-record-legacy folder is in Photoshop's Plug-ins/Generator folder (see the README).\n"
    + "3. Restart Photoshop.";

  var cep = window.__adobe_cep__;
  var connection = null; // { port, token }
  var lastState = null;
  var settingsShown = false;
  var deleteArmed = false;
  var polling = false;

  function element(id) {
    return document.getElementById(id);
  }

  function evalScript(script, callback) {
    if (!cep) {
      callback("");
      return;
    }
    cep.evalScript(script, function (result) {
      callback(result === "EvalScript error." || result === undefined || result === null ? "" : String(result));
    });
  }

  // ---- talking to the Generator plugin ----

  function rpc(cmd, args, callback) {
    if (!connection) {
      callback(new Error("not connected"));
      return;
    }
    var request = new XMLHttpRequest();
    var done = false;
    function finish(error, value) {
      if (done) return;
      done = true;
      callback(error, value);
    }
    request.open("POST", "http://127.0.0.1:" + connection.port + "/rpc", true);
    request.timeout = REQUEST_TIMEOUT_MS;
    // text/plain keeps this a simple request, with no preflight.
    request.setRequestHeader("Content-Type", "text/plain");
    request.onload = function () {
      var reply = null;
      try {
        reply = JSON.parse(request.responseText);
      } catch (error) {
        finish(new Error("unreadable reply"));
        return;
      }
      if (reply.ok) finish(null, reply.value);
      else finish(new Error(reply.error || "request failed"));
    };
    request.onerror = function () { finish(new Error("no answer")); };
    request.ontimeout = function () { finish(new Error("no answer in time")); };
    request.send(JSON.stringify({ token: connection.token, cmd: cmd, args: args || {} }));
  }

  function connect(callback) {
    evalScript("psrDiscovery()", function (text) {
      var info = null;
      try {
        info = text ? JSON.parse(text) : null;
      } catch (error) {
        info = null;
      }
      connection = info && info.port && info.token ? { port: info.port, token: info.token } : null;
      callback(Boolean(connection));
    });
  }

  function showConnectionProblem(text) {
    element("connection").textContent = text;
    element("controls").style.display = text ? "none" : "block";
  }

  function poll() {
    if (polling) return;
    polling = true;
    var ask = function () {
      rpc("state", {}, function (error, state) {
        polling = false;
        if (error) {
          // The plugin may have restarted with a new port, so look again next time.
          connection = null;
          showConnectionProblem(GENERATOR_HELP);
          return;
        }
        showConnectionProblem("");
        render(state);
      });
    };
    if (connection) {
      ask();
      return;
    }
    connect(function (found) {
      if (found) {
        ask();
      } else {
        polling = false;
        showConnectionProblem(GENERATOR_HELP);
      }
    });
  }

  function send(cmd, args, onDone) {
    rpc(cmd, args, function (error, value) {
      if (onDone) onDone(error, value);
      poll();
    });
  }

  // ---- showing the state ----

  function formatBytes(bytes) {
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  }

  // The panel refreshes every second. Writing to the page when nothing changed can make the
  // canvas cursor flicker (seen in the UXP plugin), so each write first checks the value.
  function setText(el, text) {
    if (el.textContent !== text) el.textContent = text;
  }

  function setDisplay(el, value) {
    if (el.style.display !== value) el.style.display = value;
  }

  function setDisabled(el, disabled) {
    if (el.disabled !== Boolean(disabled)) el.disabled = Boolean(disabled);
  }

  function applySettings(values) {
    SETTING_IDS.forEach(function (id) {
      if (values[id] === undefined) return;
      var el = element(id);
      if (el.type === "checkbox") el.checked = values[id] === true;
      else el.value = String(values[id]);
    });
    element("duplicateSensitivityValue").textContent = Number(element("duplicateSensitivity").value).toFixed(1);
    showRelevantSettings();
  }

  function collectSettings() {
    var values = {};
    SETTING_IDS.forEach(function (id) {
      var el = element(id);
      values[id] = el.type === "checkbox" ? el.checked : el.value;
    });
    return values;
  }

  function setRowVisible(id, visible) {
    element(id).parentNode.style.display = visible ? "" : "none";
  }

  function showRelevantSettings() {
    var mode = element("mode").value;
    setRowVisible("intervalSeconds", mode !== "history");
    setRowVisible("historyCount", mode !== "interval");
    setRowVisible("targetSeconds", element("lengthMode").value === "duration");
  }

  function render(state) {
    lastState = state;
    // Saved settings are shown once; after that the panel's own fields are the truth.
    if (!settingsShown) {
      applySettings(state.settings || {});
      settingsShown = true;
    }
    var doc = state.document;
    var exportStatus = state.exportStatus || {};
    var exporting = exportStatus.running;

    setText(element("startPause"), doc.recording ? "Stop recording this file" : "Record this file");
    setText(element("state"), doc.recording === null ? "No file open" : doc.recording ? "Recording" : "Not recording");
    setText(element("frameCount"), String(doc.frames));
    setText(element("diskSize"), formatBytes(doc.bytes));
    setText(element("duplicateCount"), String(doc.duplicates));
    setText(element("paintingTime"), doc.paintedText);
    setText(element("saveWarning"), state.diagnostics.saveError
      ? "Frames are not being saved. Check the frames folder is available. (" + state.diagnostics.saveError + ")"
      : "");
    setText(element("storagePath"), state.storageFolder || "Default: " + state.defaultStorageFolder);

    setDisabled(element("startPause"), exporting || doc.recording === null);
    setDisabled(element("exportVideo"), exporting || doc.exportableFrames === 0);
    setDisabled(element("exportImages"), exporting || doc.exportableFrames === 0);
    setDisabled(element("deleteFrames"), exporting || !doc.sessionId);
    setDisabled(element("changeStorage"), exporting);
    setDisabled(element("defaultStorage"), exporting || !state.storageFolder);

    setText(element("exportStatus"), exportStatus.text || "");
    setDisplay(element("cancelExport"), exporting ? "inline-block" : "none");
    setDisplay(element("progressTrack"), exporting && exportStatus.percent !== null ? "block" : "none");
    if (exportStatus.percent !== null && exportStatus.percent !== undefined) {
      var width = exportStatus.percent + "%";
      if (element("progressBar").style.width !== width) element("progressBar").style.width = width;
    }
    setDisplay(element("ffmpegCommand"), exportStatus.command ? "block" : "none");
    if (element("ffmpegCommand").value !== (exportStatus.command || "")) element("ffmpegCommand").value = exportStatus.command || "";
    setLibraryLocked(exporting || libraryBusy);
    // An export started from the Library: its row's note clears once the export has run and ended.
    if (libraryExportMessage) {
      if (exporting) libraryExportSeen = true;
      else if (libraryExportSeen) {
        setText(libraryExportMessage, "");
        libraryExportMessage = null;
      }
    }

    if (!DEV_TOOLS) return;
    var d = state.diagnostics;
    var t = d.timing || {};
    setText(element("devStatus"), [
      "Plugin version: " + state.pluginVersion + (state.running ? ", capturing" : ", paused"),
      "Session link: " + (doc.sessionId ? doc.method + ", found by: " + doc.origin : "not linked yet"),
      "Session ID: " + (doc.sessionId || "-"),
      "XMP re-stamps: " + doc.restamps + ", XMP problem: " + (doc.xmpError || "none"),
      "Canvas changes seen: " + doc.changes,
      "Last check: " + (d.lastReason || "-"),
      "Last capture time: " + d.lastCaptureMs + " ms (layers " + (t.infoMs || 0) + ", pixels " + (t.pixelsMs || 0) + ", duplicate check " + (t.signatureMs || 0) + ", JPEG " + (t.encodeMs || 0) + ")",
      "Canvas reads that timed out: " + (d.pixelTimeouts || 0),
      "Layer list: read " + (d.layerInfoReads || 0) + " times, reused " + (d.layerInfoReused || 0) + " times",
      "Last event's layer keys: " + (d.lastLayerKeys || "none"),
      "Last difference: " + (d.lastDifference === null ? "not compared" : d.lastDifference.toFixed(2)),
      "Skipped by errors: " + d.skippedErrors,
      "Last error: " + (d.lastError || "none"),
      "Last event keys: " + (d.lastEventKeys || "-")
    ].join("\n"));
  }

  // ---- controls ----

  function correctBackground() {
    var digits = String(element("background").value).trim().replace(/^#+/, "").toUpperCase();
    if (/^[0-9A-F]{3}$/.test(digits)) digits = digits.replace(/./g, "$&$&");
    if (/^[0-9A-F]{6}$/.test(digits)) {
      element("background").value = "#" + digits;
    } else {
      element("background").value = (lastState && lastState.settings && lastState.settings.background) || "#000000";
    }
  }

  function onSettingChanged(id) {
    if (id === "background") correctBackground();
    element("duplicateSensitivityValue").textContent = Number(element("duplicateSensitivity").value).toFixed(1);
    showRelevantSettings();
    send("setSettings", { values: collectSettings() });
  }

  function onExportClick() {
    evalScript("psrActiveDocumentName()", function (name) {
      var defaultName = (name || "timelapse") + " timelapse.mp4";
      evalScript("psrChooseVideoFile(" + JSON.stringify(defaultName) + ")", function (outputPath) {
        if (!outputPath) return;
        send("export", { outputPath: outputPath }, function (error) {
          if (error) element("exportStatus").textContent = error.message;
        });
      });
    });
  }

  function onExportImagesClick() {
    evalScript("psrChooseFolder(" + JSON.stringify("Choose a folder for the pictures") + ")", function (folder) {
      if (!folder) return;
      element("exportStatus").textContent = "Saving pictures...";
      send("exportImages", { folder: folder }, function (error) {
        if (error) element("exportStatus").textContent = error.message;
      });
    });
  }

  function setStorage(folder) {
    send("setStorageFolder", { folder: folder }, function (error) {
      element("storageMessage").textContent = error
        ? "That folder can't be used, so nothing changed. (" + error.message + ")"
        : "New frames save here. Earlier frames stay in the previous folder, and appear again if you switch back to it.";
    });
  }

  function disarmDelete() {
    deleteArmed = false;
    element("deleteFrames").textContent = "Delete this session's frames";
    element("cancelDelete").style.display = "none";
  }

  function onDeleteClick() {
    if (!deleteArmed) {
      deleteArmed = true;
      element("deleteFrames").textContent = "Yes, permanently delete";
      element("cancelDelete").style.display = "inline-block";
      return;
    }
    disarmDelete();
    send("deleteFrames", {});
  }

  // ---- library ----

  var PAGE_SIZE = 15;
  var libraryOpen = false;
  var libraryRows = [];
  var libraryShown = PAGE_SIZE;
  var libraryExpanded = {};
  var libraryBusy = false;
  var libraryLoad = 0;
  var libraryLocked = false;
  var libraryExportMessage = null;
  var libraryExportSeen = false;

  function makeElement(tag, className, text) {
    var el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function pad2(n) {
    return (n < 10 ? "0" : "") + n;
  }

  function formatDate(ms) {
    if (ms === null || ms === undefined) return "-";
    var date = new Date(ms);
    return date.getFullYear() + "-" + pad2(date.getMonth() + 1) + "-" + pad2(date.getDate()) + " " + pad2(date.getHours()) + ":" + pad2(date.getMinutes());
  }

  function fileUrl(filePath) {
    var forward = String(filePath).replace(/\\/g, "/");
    return "file:///" + encodeURI(forward.replace(/^\/+/, "")).replace(/#/g, "%23").replace(/\?/g, "%3F");
  }

  // Library buttons wait while an export or another Library change runs.
  function setLibraryLocked(locked) {
    if (locked === libraryLocked) return;
    libraryLocked = locked;
    applyLibraryLock();
  }

  function applyLibraryLock() {
    var buttons = element("libraryList").querySelectorAll("button.libAction");
    for (var i = 0; i < buttons.length; i += 1) {
      if (buttons[i].disabled !== libraryLocked) buttons[i].disabled = libraryLocked;
    }
  }

  function toggleLibrary() {
    libraryOpen = !libraryOpen;
    setText(element("libraryToggle"), (libraryOpen ? "\u25BE" : "\u25B8") + " Library");
    setDisplay(element("libraryBody"), libraryOpen ? "block" : "none");
    setDisplay(element("libraryRefresh"), libraryOpen ? "inline-block" : "none");
    if (libraryOpen) loadLibrary("");
  }

  function loadLibrary(note) {
    libraryLoad += 1;
    var load = libraryLoad;
    setText(element("libraryMessage"), "Reading the frames folder...");
    rpc("library", {}, function (error, value) {
      if (load !== libraryLoad) return;
      if (error) {
        setText(element("libraryMessage"), "The library couldn't be read. (" + error.message + ")");
        return;
      }
      libraryRows = value.rows;
      var list = element("libraryList");
      while (list.firstChild) list.removeChild(list.firstChild);
      setText(element("libraryMessage"), note || (libraryRows.length === 0 ? "No timelapses in this frames folder yet." : ""));
      drawLibraryRows(0, value.activeSessionId);
    });
  }

  function drawLibraryRows(from, activeSessionId) {
    var list = element("libraryList");
    var shown = Math.min(libraryRows.length, libraryShown);
    for (var i = from; i < shown; i += 1) list.appendChild(libraryRow(libraryRows[i], libraryRows[i].sessionId === activeSessionId));
    var remaining = libraryRows.length - shown;
    setDisplay(element("libraryMore"), remaining > 0 ? "inline-block" : "none");
    setText(element("libraryMore"), "Show more (" + remaining + " older)");
    applyLibraryLock();
  }

  function showMoreLibrary() {
    var from = Math.min(libraryShown, libraryRows.length);
    libraryShown += PAGE_SIZE;
    drawLibraryRows(from, lastState && lastState.document ? lastState.document.sessionId : "");
  }

  // One line per timelapse; clicking it shows the details and actions underneath.
  function libraryRow(row, isActive) {
    var item = makeElement("div", "libRow");
    var top = makeElement("div", "libTop");
    var thumbBox = makeElement("div", "libThumbBox");
    if (row.lastFramePath) {
      var thumb = makeElement("img", "libThumb");
      thumb.onerror = function () { thumb.style.display = "none"; };
      thumb.src = fileUrl(row.lastFramePath) + "?t=" + (row.lastCaptureAt || 0);
      thumbBox.appendChild(thumb);
    }
    top.appendChild(thumbBox);
    var text = makeElement("div", "libText");
    text.appendChild(makeElement("div", "libName", row.name + (isActive ? " (open now)" : "")));
    text.appendChild(makeElement("div", "libSummary", row.frameCount + " frames \u00B7 " + row.paintedText + " \u00B7 " + formatBytes(row.totalBytes) + " \u00B7 " + formatDate(row.lastCaptureAt || row.createdAt)));
    if (row.documentMissing) text.appendChild(makeElement("div", "libWarning", "File not found"));
    top.appendChild(text);
    var arrow = makeElement("div", "libArrow");
    top.appendChild(arrow);
    item.appendChild(top);

    var details = makeElement("div", "libDetails");
    function setOpen(open) {
      if (open) libraryExpanded[row.sessionId] = true;
      else delete libraryExpanded[row.sessionId];
      details.style.display = open ? "block" : "none";
      arrow.textContent = open ? "\u25BE" : "\u25B8";
    }
    setOpen(Boolean(libraryExpanded[row.sessionId]));
    top.addEventListener("click", function () { setOpen(!libraryExpanded[row.sessionId]); });
    item.appendChild(details);

    if (row.title && row.fileName && row.title !== row.fileName) details.appendChild(makeElement("div", "", "File: " + row.fileName));
    details.appendChild(makeElement("div", "", "Started " + formatDate(row.createdAt) + ", last frame " + formatDate(row.lastCaptureAt)));
    details.appendChild(makeElement("div", "", "Painting time: " + row.paintedText));
    if (row.documentMissing) {
      details.appendChild(makeElement("div", "libWarning", "Not found at " + row.paths.join(", ") + ". It may have been moved, renamed or deleted."));
    }
    var folderPath = makeElement("input", "libPath");
    folderPath.type = "text";
    folderPath.readOnly = true;
    folderPath.value = row.dir;
    folderPath.addEventListener("click", function () { folderPath.select(); });
    details.appendChild(folderPath);

    var buttons = makeElement("div", "row libButtons");
    var message = makeElement("div", "pre");
    function add(label, onClick) {
      var button = makeElement("button", "libAction", label);
      button.addEventListener("click", function (event) {
        event.stopPropagation();
        if (!button.disabled) onClick(button);
      });
      buttons.appendChild(button);
      return button;
    }
    if (row.lastFramePath) add("Export", function () { exportFromLibrary(row, message); });
    add("Folder", function () {
      evalScript("psrOpenFolder(" + JSON.stringify(row.dir) + ")", function (problem) {
        message.textContent = problem ? "Photoshop couldn't open the folder (" + problem + "). Its path is above; copy it into Explorer or Finder." : "";
      });
    });
    var editor = renameEditor(row, message);
    add("Rename", function () { editor.open(); });
    function confirmFirst(label, cmd) {
      var armed = false;
      var timer = null;
      add(label, function (button) {
        if (!armed) {
          armed = true;
          button.textContent = "Confirm";
          timer = setTimeout(function () { armed = false; button.textContent = label; }, 5000);
          return;
        }
        clearTimeout(timer);
        armed = false;
        button.textContent = label;
        libraryAction(cmd, { sessionId: row.sessionId }, message);
      });
    }
    if (row.frameCount > 0 || row.lastFramePath) confirmFirst("Delete frames", "libraryDeleteFrames");
    confirmFirst("Delete", "libraryDelete");
    details.appendChild(buttons);
    details.appendChild(editor.element);
    details.appendChild(message);
    return item;
  }

  // Renames the timelapse (its Library name, folder and suggested video name), not the file.
  function renameEditor(row, message) {
    var box = makeElement("div", "row libRename");
    box.style.display = "none";
    var input = makeElement("input", "libRenameInput");
    input.type = "text";
    input.placeholder = row.fileName || "Name";
    var save = makeElement("button", "libAction", "Save");
    var cancel = makeElement("button", "", "Cancel");
    box.appendChild(input);
    box.appendChild(save);
    box.appendChild(cancel);
    function close() { box.style.display = "none"; }
    function submit() {
      var title = input.value.replace(/^\s+|\s+$/g, "");
      close();
      if (title === row.title) return;
      libraryAction("libraryRename", { sessionId: row.sessionId, title: title }, message, function (value) {
        return value && value.folderMatches === false
          ? "Renamed, but its folder kept the old name, perhaps because a file in it is open in another program."
          : "";
      });
    }
    save.addEventListener("click", function (event) { event.stopPropagation(); if (!save.disabled) submit(); });
    cancel.addEventListener("click", function (event) { event.stopPropagation(); close(); });
    input.addEventListener("keydown", function (event) {
      if (event.keyCode === 13) submit();
      else if (event.keyCode === 27) close();
    });
    return {
      element: box,
      open: function () {
        input.value = row.title || row.name;
        box.style.display = "-webkit-flex";
        message.textContent = "Leave it empty to go back to the file's name.";
        input.focus();
      }
    };
  }

  // The plugin pauses capture for the change, then every open file looks its session up again.
  function libraryAction(cmd, args, message, describe) {
    if (libraryBusy || libraryLocked) return;
    libraryBusy = true;
    setLibraryLocked(true);
    send(cmd, args, function (error, value) {
      libraryBusy = false;
      if (error) {
        setLibraryLocked(false);
        message.textContent = "That didn't work. (" + error.message + ")";
        return;
      }
      loadLibrary(describe ? describe(value) : "");
    });
  }

  function exportFromLibrary(row, message) {
    var defaultName = row.name.replace(/\.[A-Za-z0-9]{1,8}$/, "") + " timelapse.mp4";
    evalScript("psrChooseVideoFile(" + JSON.stringify(defaultName) + ")", function (outputPath) {
      if (!outputPath) return;
      send("export", { sessionId: row.sessionId, outputPath: outputPath }, function (error) {
        if (error) {
          message.textContent = error.message;
          return;
        }
        message.textContent = "Exporting. Progress shows under Video.";
        libraryExportMessage = message;
        libraryExportSeen = false;
      });
    });
  }

  // ---- theme ----

  function applyTheme() {
    if (!cep) return;
    try {
      var skin = JSON.parse(cep.getHostEnvironment()).appSkinInfo;
      var color = skin.panelBackgroundColor.color;
      document.body.style.backgroundColor = "rgb(" + Math.round(color.red) + "," + Math.round(color.green) + "," + Math.round(color.blue) + ")";
      document.body.className = color.red > 128 ? "light" : "";
    } catch (error) {
      // Keeps the default colours.
    }
  }

  // ---- wiring ----

  element("startPause").addEventListener("click", function () {
    if (lastState && lastState.document.recording !== null) send("setRecording", { on: !lastState.document.recording });
  });
  SETTING_IDS.forEach(function (id) {
    element(id).addEventListener("change", function () { onSettingChanged(id); });
  });
  element("duplicateSensitivity").addEventListener("input", function () {
    element("duplicateSensitivityValue").textContent = Number(element("duplicateSensitivity").value).toFixed(1);
  });
  element("exportVideo").addEventListener("click", onExportClick);
  element("exportImages").addEventListener("click", onExportImagesClick);
  element("cancelExport").addEventListener("click", function () { send("cancelExport", {}); });
  element("changeStorage").addEventListener("click", function () {
    evalScript("psrChooseFolder(" + JSON.stringify("Choose where to save frames") + ")", function (folder) {
      if (folder) setStorage(folder);
    });
  });
  element("defaultStorage").addEventListener("click", function () { setStorage(""); });
  element("deleteFrames").addEventListener("click", onDeleteClick);
  element("libraryToggle").addEventListener("click", toggleLibrary);
  element("libraryRefresh").addEventListener("click", function () { loadLibrary(""); });
  element("libraryMore").addEventListener("click", showMoreLibrary);
  element("cancelDelete").addEventListener("click", disarmDelete);

  // Space is Photoshop's pan key, so after a click it must not press the button or tick the box
  // that still has focus.
  document.addEventListener("click", function (event) {
    var target = event.target;
    var tag = target && target.tagName ? target.tagName.toLowerCase() : "";
    var type = String(target && target.type || "").toLowerCase();
    if (tag === "button" || (tag === "input" && (type === "checkbox" || type === "range"))) {
      setTimeout(function () { target.blur(); }, 0);
    }
  }, true);

  if (DEV_TOOLS) element("devSection").style.display = "block";
  if (cep) cep.addEventListener("com.adobe.csxs.events.ThemeColorChanged", applyTheme);
  applyTheme();
  showRelevantSettings();
  poll();
  setInterval(poll, POLL_MS);
})();
