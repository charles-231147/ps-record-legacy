// Sessions, settings and per-file recording choices on disk. Same folder layout and file
// formats as the UXP plugin's sessionStore, settingsStore and recordingStates, so a frames
// folder can be shared between the two plugins.
"use strict";

const fs = require("fs");
const path = require("path");

function call(fn) {
  const args = Array.prototype.slice.call(arguments, 1);
  return new Promise(function (resolve, reject) {
    args.push(function (error, result) {
      if (error) reject(error);
      else resolve(result);
    });
    fn.apply(fs, args);
  });
}

function readText(file) {
  return call(fs.readFile, file, "utf8").then(null, function () { return null; });
}

function writeText(file, text) {
  return call(fs.writeFile, file, text, "utf8");
}

// Node 4 has no recursive mkdir. A step that fails (such as a network share's root) is skipped;
// only the folder itself must exist at the end.
function ensureFolder(folder) {
  const target = path.resolve(folder);
  const parts = target.split(path.sep);
  let current = parts.shift() + path.sep;
  parts.forEach(function (part) {
    if (!part) return;
    current = path.join(current, part);
    try {
      fs.mkdirSync(current);
    } catch (error) {
      // Already there, or not ours to create.
    }
  });
  if (!fs.existsSync(target)) throw new Error("could not create the folder " + target);
}

// Where settings live, and the default frames folder.
function defaultDataRoot() {
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || path.join(process.env.USERPROFILE || "C:\\", "AppData", "Roaming"), "PS Record Legacy");
  }
  return path.join(process.env.HOME || "/tmp", "Library", "Application Support", "PS Record Legacy");
}

function createSessionStore(options) {
  const lib = options.lib;
  let root = options.root;

  // Session ID to its folder, for the current root.
  let knownDirs = {};
  // While an export reads a session's frames, no folder may be renamed.
  let renamesPaused = false;

  // The folder of a session, found by the ID at the end of its name, so it works after the UXP
  // plugin renames it to "<document name> (<ID>)". null if there is none yet.
  function findDir(sessionId) {
    if (knownDirs[sessionId] && fs.existsSync(knownDirs[sessionId])) return knownDirs[sessionId];
    const sessions = path.join(root, "sessions");
    let names = [];
    try { names = fs.readdirSync(sessions); } catch (error) { names = []; }
    const name = names.indexOf(sessionId) !== -1 ? sessionId : names.filter(function (entry) {
      return lib.sessionIdOfFolder(entry) === sessionId;
    })[0];
    if (!name) return null;
    knownDirs[sessionId] = path.join(sessions, name);
    return knownDirs[sessionId];
  }

  // A new session's folder is named the way the UXP plugin names it.
  function dirForNewSession(sessionId, documentName) {
    const dir = path.join(root, "sessions", lib.folderNameFor(documentName, sessionId));
    knownDirs[sessionId] = dir;
    return dir;
  }

  function indexPath() {
    return path.join(root, "session-index.json");
  }

  function sessionsDir() {
    return path.join(root, "sessions");
  }

  // A folder may have been renamed since a session object was made (another file with the same
  // ID, or the Library), so reads and writes always use the newest known folder.
  function syncDir(session) {
    const known = knownDirs[session.sessionId];
    if (known) session.dir = known;
  }

  // The name a session is shown and stored under: the one given in the Library, else its file's.
  function displayName(manifest) {
    return manifest.title || manifest.documentName;
  }

  // Renames the session's folder to match its display name. A failed rename changes nothing:
  // the old folder keeps working. Resolves true if the folder was renamed.
  function matchFolderName(session) {
    syncDir(session);
    const wanted = lib.folderNameFor(displayName(session.manifest), session.sessionId);
    if (path.basename(session.dir) === wanted) return Promise.resolve(false);
    const target = path.join(sessionsDir(), wanted);
    if (fs.existsSync(target)) return Promise.resolve(false);
    return call(fs.rename, session.dir, target).then(function () {
      session.dir = target;
      knownDirs[session.sessionId] = target;
      return true;
    }, function () {
      return false; // Kept where it is, for example if a file inside is open in another program.
    });
  }

  // Records the document's current name and renames the folder to match, unless the session was
  // given its own name in the Library. Must not run while frames are being written or read.
  // Resolves true if the folder was renamed.
  function adoptName(session, documentName) {
    if (!documentName || renamesPaused) return Promise.resolve(false);
    const nameChanged = session.manifest.documentName !== documentName;
    session.manifest.documentName = documentName;
    return matchFolderName(session).then(function (renamed) {
      if (!nameChanged) return renamed;
      return writeManifest(session).then(function () { return renamed; }, function () { return renamed; });
    });
  }

  // The backup is written first, so a crash mid-save leaves at least one intact copy.
  function writeManifest(session) {
    syncDir(session);
    const text = lib.serializeManifest(session.manifest);
    return writeText(path.join(session.dir, "manifest.backup.json"), text)
      .then(function () { return writeText(path.join(session.dir, "manifest.json"), text); });
  }

  function readManifest(dir) {
    return Promise.all([readText(path.join(dir, "manifest.json")), readText(path.join(dir, "manifest.backup.json"))])
      .then(function (texts) { return lib.chooseManifest(texts[0], texts[1]); });
  }

  function openSession(sessionId, documentName, now) {
    const dir = findDir(sessionId) || dirForNewSession(sessionId, documentName);
    ensureFolder(path.join(dir, "frames"));
    return readManifest(dir).then(function (existing) {
      const session = {
        sessionId: sessionId,
        dir: dir,
        manifest: existing || lib.createManifest(sessionId, documentName, now),
        resumed: Boolean(existing)
      };
      if (!existing) return writeManifest(session).then(function () { return session; });
      return adoptName(session, documentName).then(function () { return session; }, function () { return session; });
    });
  }

  function readSession(sessionId) {
    const dir = findDir(sessionId);
    if (!dir) return Promise.resolve(null);
    return readManifest(dir).then(function (manifest) {
      return manifest ? { sessionId: sessionId, dir: dir, manifest: manifest, resumed: true } : null;
    });
  }

  // False if a chosen frames folder can't be reached, such as on an unplugged drive.
  function rootAvailable() {
    return root === options.root || fs.existsSync(root);
  }

  function framePath(session, file) {
    syncDir(session);
    return path.join(session.dir, "frames", file);
  }

  // writeJpeg(file) writes the picture to that path. It goes to a temporary name first, so a
  // failed write never leaves a broken frame, and the manifest never lists a missing one.
  function saveJpeg(session, file, writeJpeg) {
    const finalPath = framePath(session, file);
    const partPath = finalPath + ".part";
    return Promise.resolve(writeJpeg(partPath))
      .then(function () { return call(fs.rename, partPath, finalPath).then(null, function () {
        // Windows won't rename over an existing file.
        return call(fs.unlink, finalPath).then(null, function () {}).then(function () { return call(fs.rename, partPath, finalPath); });
      }); })
      .then(function () { return call(fs.stat, finalPath); })
      .then(function (stat) { return stat.size; });
  }

  function saveFrame(session, writeJpeg, info) {
    return saveJpeg(session, lib.nextFrameFile(session.manifest), writeJpeg).then(function (bytes) {
      const entry = lib.appendFrame(session.manifest, Object.assign({}, info, { bytes: bytes }));
      return writeManifest(session).then(function () { return entry; });
    });
  }

  function savePendingLast(session, writeJpeg, info) {
    return saveJpeg(session, lib.PENDING_LAST_FILE, writeJpeg).then(function (bytes) {
      const entry = lib.setPendingLast(session.manifest, Object.assign({}, info, { bytes: bytes }));
      return writeManifest(session).then(function () { return entry; });
    });
  }

  // Removes the frames but keeps the session, so the document stays linked to it. The painting
  // time stays too; an estimate has to be saved now, because it comes from the frames.
  function deleteFrames(session) {
    syncDir(session);
    const folder = path.join(session.dir, "frames");
    return call(fs.readdir, folder).then(function (names) {
      return names.reduce(function (chain, name) {
        return chain.then(function () { return call(fs.unlink, path.join(folder, name)); });
      }, Promise.resolve());
    }).then(function () {
      const manifest = session.manifest;
      session.manifest = lib.createManifest(manifest.sessionId, manifest.documentName, manifest.createdAt);
      if (manifest.title) session.manifest.title = manifest.title;
      const painted = lib.paintTimeOf(manifest);
      if (painted.ms > 0) session.manifest.paintedMs = painted.ms;
      if (painted.estimated) session.manifest.paintedEstimated = true;
      return writeManifest(session);
    });
  }

  // Every session in the current root, in no particular order. Folders without a readable
  // manifest are left out.
  function listSessions() {
    let names = [];
    try { names = fs.readdirSync(sessionsDir()); } catch (error) { names = []; }
    const sessions = [];
    return names.reduce(function (chain, name) {
      return chain.then(function () {
        const sessionId = lib.sessionIdOfFolder(name);
        if (!sessionId) return null;
        const dir = path.join(sessionsDir(), name);
        return readManifest(dir).then(function (manifest) {
          if (!manifest || manifest.sessionId !== sessionId) return;
          if (!knownDirs[sessionId]) knownDirs[sessionId] = dir;
          sessions.push({ sessionId: sessionId, dir: dir, manifest: manifest, resumed: true });
        });
      });
    }, Promise.resolve()).then(function () { return sessions; });
  }

  // Gives a session its own name, used for its folder and the Library instead of its file's name.
  // An empty name goes back to following the file. The document itself is not renamed. Must not
  // run while frames are being written or read. Resolves the session, with folderMatches false
  // if the folder kept an old name.
  function renameSession(sessionId, title) {
    if (renamesPaused) return Promise.reject(new Error("a video is being exported; try again when it has finished"));
    return readSession(sessionId).then(function (session) {
      if (!session) throw new Error("this timelapse is no longer in the frames folder");
      const cleaned = String(title || "").replace(/\s+/g, " ").trim();
      if (cleaned) session.manifest.title = cleaned;
      else delete session.manifest.title;
      return matchFolderName(session)
        .then(function () { return writeManifest(session); })
        .then(function () {
          session.folderMatches = path.basename(session.dir) === lib.folderNameFor(displayName(session.manifest), sessionId);
          return session;
        });
    });
  }

  // Removes the session's folder and its saved paths. Only the files PS Record writes are
  // deleted; anything else someone put in the folder is kept, along with the folder itself.
  // A document still carrying the ID starts a fresh session the next time it records.
  function deleteSession(sessionId) {
    const dir = findDir(sessionId);
    let work = Promise.resolve();
    if (dir) {
      const frames = path.join(dir, "frames");
      let names = [];
      try { names = fs.readdirSync(frames); } catch (error) { names = []; }
      names.forEach(function (name) {
        if (/^\d{6}\.jpg$/.test(name) || name === lib.PENDING_LAST_FILE) {
          work = work.then(function () { return call(fs.unlink, path.join(frames, name)).then(null, function () {}); });
        }
      });
      work = work.then(function () { removeFolderIfEmpty(frames); });
      ["manifest.json", "manifest.backup.json"].forEach(function (name) {
        work = work.then(function () { return call(fs.unlink, path.join(dir, name)).then(null, function () {}); });
      });
      work = work.then(function () { removeFolderIfEmpty(dir); });
    }
    return work.then(function () {
      delete knownDirs[sessionId];
      return forgetSessionPaths(sessionId);
    });
  }

  function removeFolderIfEmpty(folder) {
    try {
      if (fs.readdirSync(folder).length === 0) fs.rmdirSync(folder);
    } catch (error) {
      // Left in place; an empty folder does no harm.
    }
  }

  // Every saved path linked to each session ID, for the Library.
  function pathsBySession() {
    return readIndex().then(function (index) {
      const paths = {};
      Object.keys(index).forEach(function (filePath) {
        const sessionId = index[filePath];
        if (typeof sessionId !== "string") return;
        (paths[sessionId] = paths[sessionId] || []).push(filePath);
      });
      return paths;
    });
  }

  function forgetSessionPaths(sessionId) {
    return readIndex().then(function (index) {
      const kept = {};
      Object.keys(index).forEach(function (filePath) {
        if (index[filePath] !== sessionId) kept[filePath] = index[filePath];
      });
      if (Object.keys(kept).length === Object.keys(index).length) return null;
      return writeText(indexPath(), JSON.stringify(kept));
    });
  }

  function readIndex() {
    return readText(indexPath()).then(function (text) {
      try {
        const index = JSON.parse(text);
        return index && typeof index === "object" ? index : {};
      } catch (error) {
        return {};
      }
    });
  }

  function findSessionIdByPath(filePath) {
    return readIndex().then(function (index) { return index[filePath] || null; });
  }

  function rememberPath(filePath, sessionId) {
    return readIndex().then(function (index) {
      if (index[filePath] === sessionId) return null;
      index[filePath] = sessionId;
      return writeText(indexPath(), JSON.stringify(index));
    });
  }

  function checkWritable(folder) {
    ensureFolder(folder);
    const probe = path.join(folder, ".timelapse-write-test");
    return writeText(probe, "ok")
      .then(function () { return readText(probe); })
      .then(function (text) {
        if (text !== "ok") throw new Error("could not read back a test file");
        return call(fs.unlink, probe);
      });
  }

  function setRoot(folder) {
    root = folder;
    knownDirs = {};
  }

  function getRoot() {
    return root;
  }

  return {
    adoptName: adoptName,
    checkWritable: checkWritable,
    deleteFrames: deleteFrames,
    deleteSession: deleteSession,
    listSessions: listSessions,
    pathsBySession: pathsBySession,
    pauseRenames: function (paused) { renamesPaused = Boolean(paused); },
    renameSession: renameSession,
    findSessionIdByPath: findSessionIdByPath,
    framePath: framePath,
    getRoot: getRoot,
    openSession: openSession,
    readSession: readSession,
    rememberPath: rememberPath,
    saveFrame: saveFrame,
    savePendingLast: savePendingLast,
    rootAvailable: rootAvailable,
    setRoot: setRoot
  };
}

// A JSON object of known keys. A missing or damaged file means defaults, and a failed save is
// ignored: settings must never interrupt painting.
function createJsonStore(file, accept) {
  let values = {};

  function load() {
    return readText(file).then(function (text) {
      values = {};
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object") {
          Object.keys(parsed).forEach(function (key) {
            if (accept(key, parsed[key])) values[key] = parsed[key];
          });
        }
      } catch (error) {
        // Defaults.
      }
      return values;
    });
  }

  function get(key) {
    return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : undefined;
  }

  function all() {
    return Object.assign({}, values);
  }

  function save(changes) {
    Object.keys(changes).forEach(function (key) {
      if (accept(key, changes[key])) values[key] = changes[key];
    });
    try {
      ensureFolder(path.dirname(file));
    } catch (error) {
      return Promise.resolve();
    }
    return writeText(file, JSON.stringify(values)).then(null, function () {});
  }

  return { all: all, get: get, load: load, save: save };
}

function createSettingsStore(file, knownKeys) {
  return createJsonStore(file, function (key, value) {
    return knownKeys.indexOf(key) !== -1 && (typeof value === "string" || typeof value === "boolean");
  });
}

function createRecordingStates(file) {
  return createJsonStore(file, function (key, value) { return typeof value === "boolean"; });
}

module.exports = {
  createRecordingStates: createRecordingStates,
  createSessionStore: createSessionStore,
  createSettingsStore: createSettingsStore,
  defaultDataRoot: defaultDataRoot,
  ensureFolder: ensureFolder,
  readText: readText,
  writeText: writeText
};
