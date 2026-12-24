// Builds the Library's list of sessions, like the UXP plugin's src/storage/library.js.
"use strict";

const path = require("path");

// One row per session, most recently captured first.
// sessions: from the store's listSessions(). pathsBySession: session ID to saved file paths.
// fileExists(path): true or false for a saved document path.
function buildLibrary(options) {
  const lib = options.lib;
  const pathsBySession = options.pathsBySession || {};
  const rows = options.sessions.map(function (session) {
    const manifest = session.manifest;
    const frames = lib.framesForExport(manifest);
    const last = frames[frames.length - 1] || null;
    const paths = pathsBySession[session.sessionId] || [];
    return {
      sessionId: session.sessionId,
      dir: session.dir,
      // The name given in the Library wins; fileName is the document's own name.
      name: manifest.title || manifest.documentName || "Untitled",
      title: manifest.title || "",
      fileName: manifest.documentName || "",
      frameCount: manifest.frames.length,
      totalBytes: lib.totalBytes(manifest),
      painted: lib.paintTimeOf(manifest), // As of the last saved frame.
      createdAt: numberOrNull(manifest.createdAt),
      lastCaptureAt: last ? numberOrNull(last.timestamp) : null,
      lastFramePath: last ? path.join(session.dir, "frames", last.file) : null,
      paths: paths,
      documentMissing: allMissing(paths, options.fileExists)
    };
  });
  return rows.sort(function (a, b) { return activity(b) - activity(a); });
}

function numberOrNull(value) {
  return typeof value === "number" && isFinite(value) ? value : null;
}

function activity(row) {
  return row.lastCaptureAt || row.createdAt || 0;
}

// Missing only when every saved path is gone. A session linked only through the ID inside the
// document has no path, so nothing can be said about it.
function allMissing(paths, fileExists) {
  if (paths.length === 0) return false;
  return paths.every(function (filePath) {
    try {
      return !fileExists(filePath);
    } catch (error) {
      return false; // Unknown is not missing.
    }
  });
}

module.exports = { buildLibrary: buildLibrary };
