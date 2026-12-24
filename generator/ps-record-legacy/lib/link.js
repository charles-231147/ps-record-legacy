// Links a document to its session, like the UXP plugin's documentLink.js: first through the
// session ID in the file's XMP, then through the saved file path.
"use strict";

const path = require("path");

const LINK_JSX = path.join(__dirname, "..", "jsx", "link.jsx");

function createDocumentLink(options) {
  const generator = options.generator;
  const store = options.store;
  const createSessionId = options.createSessionId;

  // Returns { name, path, sessionId, written, paintedMs, paintedEstimated, paintWritten, error }.
  function runLinkScript(documentId, writeSessionId, paintTime) {
    return Promise.resolve(generator.evaluateJSXFile(LINK_JSX, {
      documentId: documentId,
      writeSessionId: writeSessionId || "",
      writePaintedMs: paintTime ? String(Math.round(paintTime.ms)) : "",
      writePaintedEstimated: Boolean(paintTime && paintTime.estimated)
    }))
      .then(function (value) {
        const result = typeof value === "string" ? JSON.parse(value) : value;
        if (!result || typeof result !== "object") throw new Error("the link script returned nothing");
        return result;
      });
  }

  // Reads only. Returns { info, found } where found is null if the document has no known session.
  function findExisting(documentId) {
    return runLinkScript(documentId, "").then(function (info) {
      const xmpError = info.error ? "read: " + info.error : null;
      if (info.sessionId) return { info: info, found: { sessionId: info.sessionId, method: "XMP", origin: "XMP read", xmpError: xmpError } };
      if (!info.path) return { info: info, found: null };
      return store.findSessionIdByPath(info.path).then(function (sessionId) {
        return { info: info, found: sessionId ? { sessionId: sessionId, method: "file path", origin: "path index", xmpError: xmpError } : null };
      });
    });
  }

  // Finds or creates the session ID and stamps it into the document.
  // Returns { info, sessionId, method, origin, xmpError }.
  function resolve(documentId, now, random) {
    return findExisting(documentId).then(function (result) {
      const info = result.info;
      if (result.found && result.found.method === "XMP") {
        return Object.assign({ info: info }, result.found);
      }
      const sessionId = result.found ? result.found.sessionId : createSessionId(now, random);
      const origin = result.found ? "path index" : "new";
      const fallbackMethod = info.path ? "file path" : "this Photoshop run only (unsaved)";
      if (info.error) {
        return { info: info, sessionId: sessionId, method: fallbackMethod, origin: origin, xmpError: "read: " + info.error };
      }
      return runLinkScript(documentId, sessionId).then(function (written) {
        if (written.written === sessionId) return { info: info, sessionId: sessionId, method: "XMP", origin: origin, xmpError: null };
        const problem = written.error ? "write: " + written.error : "write: value did not read back";
        return { info: info, sessionId: sessionId, method: fallbackMethod, origin: origin, xmpError: problem };
      }, function (error) {
        return { info: info, sessionId: sessionId, method: fallbackMethod, origin: origin, xmpError: "write: " + (error && error.message || error) };
      });
    });
  }

  // Puts the ID back if the document has lost it. Returns the value that was found.
  function ensureStamped(documentId, sessionId) {
    return runLinkScript(documentId, sessionId).then(function (result) {
      return { found: result.sessionId, info: result };
    });
  }

  // The file's painting time as { ms, estimated }, or null if it has none. Fails if the metadata
  // can't be read, so the caller never mistakes that for no time.
  function readPaintTime(documentId) {
    return runLinkScript(documentId, "").then(function (info) {
      if (info.error) throw new Error(info.error);
      const ms = info.paintedMs ? Number(info.paintedMs) : NaN;
      return isFinite(ms) && ms >= 0 ? { ms: ms, estimated: info.paintedEstimated === "true" } : null;
    });
  }

  // Returns false if it wasn't written: the script leaves a file alone unless it is in front and
  // already has unsaved changes, so this never causes a save prompt.
  function writePaintTime(documentId, paintTime) {
    return runLinkScript(documentId, "", paintTime).then(function (info) {
      if (info.error) throw new Error(info.error);
      return info.paintWritten === "true";
    });
  }

  return { ensureStamped: ensureStamped, findExisting: findExisting, readPaintTime: readPaintTime, resolve: resolve, writePaintTime: writePaintTime };
}

module.exports = { createDocumentLink: createDocumentLink };
