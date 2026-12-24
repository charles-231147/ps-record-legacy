// Keeps each open file's painting time, like the UXP plugin's paintTracker.js, whether or not the
// file is being recorded. The total is held here while the file is open and written into its
// metadata. Photoshop brings back older metadata on an undo, so the total is never read again
// while the file is open.
//
// The once-a-minute write runs only straight after an edit, when we know the pen is up (see the
// top of capture.js). The other write, once the clock has stopped, comes from the timer.
"use strict";

const TICK_MS = 1000;
const WRITE_EVERY_MS = 60000;
const RETRY_DELAY_MS = 5000;

function createPaintTracker(options) {
  const lib = options.lib;
  const link = options.link;
  const sessionLookup = options.sessionLookup;
  const runExclusive = options.runExclusive;
  const withTimeout = options.withTimeout;
  const now = options.now || Date.now;
  const entries = {}; // document id -> entry
  const diagnostics = { lastError: "", writes: 0 };
  let activeId = null;
  let working = false;
  let timer = null;

  function failed(entry, error) {
    entry.retryAt = now() + RETRY_DELAY_MS;
    diagnostics.lastError = error && error.message ? error.message : String(error);
  }

  function totalMs(entry) {
    return Math.round(entry.base.ms + entry.clock.countedMs);
  }

  // changes: the file's count of picture changes, which is its edit marker.
  // Returns true if this call saw an edit.
  function observe(documentId, changes) {
    if (documentId !== activeId) {
      const previous = entries[activeId];
      if (previous) {
        lib.stopClock(previous.clock);
        previous.clock.marker = null; // Coming back to a file is not an edit.
      }
      activeId = documentId;
    }
    if (documentId === null) return false;
    let entry = entries[documentId];
    if (!entry) {
      // base is the time from before this file was opened, or null until it is known.
      entry = { clock: lib.createClock(), base: null, writtenMs: null, edited: false, pendingSince: null, refused: false, retryAt: 0 };
      entries[documentId] = entry;
    }
    const edited = lib.tick(entry.clock, now(), changes);
    if (edited) {
      entry.edited = true;
      entry.refused = false;
      if (entry.pendingSince === null) entry.pendingSince = now();
    }
    return edited;
  }

  // A failed read leaves base unknown, so the stored total is never overwritten by a smaller one.
  function load(documentId, entry, found) {
    // A read that Photoshop never answers must not stop painting time for every file.
    return withTimeout(link.readPaintTime(documentId), "Reading the painting time").then(function (stored) {
      if (stored) {
        entry.base = stored;
        entry.writtenMs = stored.ms;
        return;
      }
      // A timelapse from before painting time existed gives an estimate.
      entry.base = found.session ? lib.paintTimeOf(found.session.manifest) : { ms: 0, estimated: false };
    });
  }

  function writeDue(entry, afterEdit) {
    if (!entry.base || !entry.edited || entry.refused || now() < entry.retryAt || totalMs(entry) === entry.writtenMs) return false;
    if (!lib.isRunning(entry.clock)) return true;
    return afterEdit && entry.pendingSince !== null && now() - entry.pendingSince >= WRITE_EVERY_MS;
  }

  function write(documentId, entry) {
    return runExclusive(function () {
      const ms = totalMs(entry);
      return link.writePaintTime(documentId, { ms: ms, estimated: entry.base.estimated }).then(function (written) {
        // Not written if the file has no unsaved changes or is no longer in front. Asking again
        // is no use until the next edit.
        if (!written) {
          entry.refused = true;
          return;
        }
        entry.writtenMs = ms;
        entry.pendingSince = null;
        diagnostics.writes += 1;
      });
    });
  }

  // Failures are only recorded: this must never interrupt painting.
  function check(documentId, changes) {
    const afterEdit = observe(documentId, changes);
    if (documentId === null || working) return Promise.resolve();
    const entry = entries[documentId];
    let work = null;
    // The controller's own lookup goes first, so its script and this one don't race.
    const found = entry.base ? null : sessionLookup(documentId);
    if (found && now() >= entry.retryAt) work = load(documentId, entry, found);
    else if (writeDue(entry, afterEdit)) work = write(documentId, entry);
    if (!work) return Promise.resolve();
    working = true;
    return work.then(function () { working = false; }, function (error) {
      working = false;
      failed(entry, error);
    });
  }

  function forget(documentId) {
    delete entries[documentId];
    if (activeId === documentId) activeId = null;
  }

  // { ms, estimated }, or null if the file's time isn't known yet.
  function timeFor(documentId) {
    const entry = entries[documentId];
    return entry && entry.base ? { ms: totalMs(entry), estimated: entry.base.estimated } : null;
  }

  // onTick is called every second and should call check for the file in front.
  function start(onTick) {
    if (!timer) timer = setInterval(onTick, TICK_MS);
  }

  function stop() {
    clearInterval(timer);
    timer = null;
  }

  return { check: check, diagnostics: diagnostics, forget: forget, observe: observe, start: start, stop: stop, timeFor: timeFor };
}

module.exports = { createPaintTracker: createPaintTracker };
