// Turns a session's frames into an H.264 MP4 with the bundled ffmpeg. It follows the UXP
// plugin's export: each frame is scaled to fit the video and placed by the anchor, the video
// fades into the final frame, then holds on it. If ffmpeg can't run, exportImages() writes
// numbered JPEGs and the ffmpeg command, like the UXP plugin's fallback.
"use strict";

const fs = require("fs");
const path = require("path");
const childProcess = require("child_process");
const store = require("./store.js");

const PROGRESS_THROTTLE_MS = 250;

function isWindows() {
  return process.platform === "win32";
}

// The bundled binary first, then one on the PATH (useful while developing).
function findFfmpeg(pluginDir) {
  const bundled = path.join(pluginDir, "bin", isWindows() ? "ffmpeg.exe" : "ffmpeg");
  return fs.existsSync(bundled) ? bundled : (isWindows() ? "ffmpeg.exe" : "ffmpeg");
}

// A downloaded Mac binary is quarantined and may have lost its execute bit.
function prepareFfmpeg(ffmpegPath) {
  if (process.platform !== "darwin" || ffmpegPath.indexOf("/") === -1) return Promise.resolve();
  try {
    fs.chmodSync(ffmpegPath, parseInt("755", 8));
  } catch (error) {
    // Already executable, or not ours to change.
  }
  return new Promise(function (resolve) {
    const child = childProcess.spawn("xattr", ["-d", "com.apple.quarantine", ffmpegPath]);
    child.on("error", function () { resolve(); });
    child.on("close", function () { resolve(); });
  });
}

// A frame is usable if its file starts and ends like a JPEG. Damaged frames are left out
// rather than stopping the export.
function isUsableJpeg(file) {
  let handle = null;
  try {
    const size = fs.statSync(file).size;
    if (size < 4) return false;
    handle = fs.openSync(file, "r");
    // Buffer.alloc is missing in Node 4, and new Buffer() warns in newer Node.
    const start = Buffer.alloc ? Buffer.alloc(2) : new Buffer(2);
    const end = Buffer.alloc ? Buffer.alloc(2) : new Buffer(2);
    fs.readSync(handle, start, 0, 2, 0);
    fs.readSync(handle, end, 0, 2, size - 2);
    return start[0] === 0xff && start[1] === 0xd8 && end[0] === 0xff && end[1] === 0xd9;
  } catch (error) {
    return false;
  } finally {
    if (handle !== null) fs.closeSync(handle);
  }
}

const QUALITY = 18;
const HOLD_QUANTIZER = 12;

function concatPath(file) {
  return "'" + file.replace(/\\/g, "/").replace(/'/g, "'\\''") + "'";
}

// The filter that fits one picture into the video, as layout.placeFrame does: scale to fit,
// snap a gap of 2 pixels or less to the full size, and put any leftover space where the anchor says.
function fitFilter(layout, settings) {
  const W = layout.width;
  const H = layout.height;
  const factor = "min(" + W + "/iw," + H + "/ih)";
  const size = function (input, full) {
    return "'if(lte(" + full + "-round(" + input + "*" + factor + "),2)," + full + ",max(1,round(" + input + "*" + factor + ")))'";
  };
  const anchor = settings.anchor;
  const x = anchor.indexOf("left") !== -1 ? "0" : anchor.indexOf("right") !== -1 ? "ow-iw" : "'round((ow-iw)/2)'";
  const y = anchor.indexOf("top") !== -1 ? "0" : anchor.indexOf("bottom") !== -1 ? "oh-ih" : "'round((oh-ih)/2)'";
  return "scale=w=" + size("iw", W) + ":h=" + size("ih", H) + ":flags=bicubic,format=rgb24"
    + ",pad=" + W + ":" + H + ":" + x + ":" + y + ":color=0x" + settings.background.slice(1)
    + ",setsar=1";
}

// Builds the ffmpeg arguments for a plan. frames are the usable frames, with .path set.
function buildFfmpegArgs(frames, plan, settings, layout, bitrate, listPath, outputPath) {
  const fps = plan.fps;
  const runs = plan.runs;
  const last = runs[runs.length - 1];
  const fading = Boolean(last.fade);
  const mainRuns = runs.slice(0, runs.length - 1);
  const mainCount = mainRuns.reduce(function (sum, run) { return sum + run.repeat; }, 0);
  const tailCount = (fading ? last.fade + last.repeat - 1 : last.repeat) + plan.holdCount;
  const fit = fitFilter(layout, settings);
  const args = ["-hide_banner", "-y"];
  const chains = [];
  let input = 0;

  if (mainCount > 0) {
    args.push("-f", "concat", "-safe", "0", "-i", listPath);
    chains.push("[" + input + ":v]" + fit + ",fps=" + fps + ",trim=end_frame=" + mainCount + ",setpts=PTS-STARTPTS[main]");
    input += 1;
  }
  if (fading) {
    const previous = frames[mainRuns[mainRuns.length - 1].frameIndex];
    args.push("-loop", "1", "-framerate", String(fps), "-i", previous.path);
    chains.push("[" + input + ":v]" + fit + ",trim=end_frame=" + tailCount + "[before]");
    input += 1;
  }
  args.push("-loop", "1", "-framerate", String(fps), "-i", frames[last.frameIndex].path);
  chains.push("[" + input + ":v]" + fit + ",trim=end_frame=" + tailCount + (fading ? "[after]" : "[tail]"));
  if (fading) {
    // Step n of the fade shows n/fade of the final frame, ending fully on it, as the UXP encoder does.
    // The step comes from the timestamp: blend's frame counter N starts at 1 in some ffmpeg builds.
    chains.push("[before][after]blend=all_expr='A+(B-A)*min(1,(round(T*" + fps + ")+1)/" + last.fade + ")':shortest=1[tail]");
  }
  // Standard limited-range BT.709, converted here and tagged below, as the UXP plugin's 1.5.1 does.
  const toVideo = "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p";
  chains.push(mainCount > 0 ? "[main][tail]concat=n=2:v=1:a=0," + toVideo + "[video]" : "[tail]" + toVideo + "[video]");

  // Constant quality rather than a bitrate: a target bitrate let encoders starve a timelapse
  // whose frames barely change. Like the UXP plugin: quality 18 for the drawing, 12 for the final
  // hold, which starts on a fresh keyframe. `bitrate` only caps rare, very busy frames.
  const total = mainCount + tailCount;
  const holdStart = total - plan.holdCount;
  const quality = ["-crf", String(QUALITY)];
  // The colour tags go into the H.264 stream itself; ffmpeg 7+ takes -color_* from the frames.
  const x264 = ["colorprim=bt709", "transfer=bt709", "colormatrix=bt709", "range=tv"];
  if (plan.holdCount > 0 && holdStart > 0) {
    quality.push("-force_key_frames", "expr:eq(n," + holdStart + ")");
    x264.push("zones=" + holdStart + "," + (total - 1) + ",q=" + HOLD_QUANTIZER);
  }
  quality.push("-x264-params", x264.join(":"));
  return args.concat([
    "-filter_complex", chains.join(";"),
    "-map", "[video]",
    "-r", String(fps),
    "-c:v", "libx264",
    "-preset", "medium"
  ], quality, [
    "-maxrate", String(bitrate * 4),
    "-bufsize", String(bitrate * 8),
    "-pix_fmt", "yuv420p",
    "-colorspace", "bt709",
    "-color_primaries", "bt709",
    "-color_trc", "bt709",
    "-color_range", "tv",
    "-movflags", "+faststart",
    "-f", "mp4",
    "-progress", "pipe:1",
    "-nostats",
    outputPath
  ]);
}

function buildConcatList(frames, plan) {
  const mainRuns = plan.runs.slice(0, plan.runs.length - 1);
  const lines = ["ffconcat version 1.0"];
  mainRuns.forEach(function (run) {
    lines.push("file " + concatPath(frames[run.frameIndex].path));
    lines.push("duration " + (run.repeat / plan.fps).toFixed(6));
  });
  // The concat reader ignores the last entry's duration, so the last picture is listed again.
  // trim cuts the video to the exact frame count.
  if (mainRuns.length > 0) lines.push("file " + concatPath(frames[mainRuns[mainRuns.length - 1].frameIndex].path));
  return lines.join("\n") + "\n";
}

function createExporter(deps) {
  const lib = deps.lib;
  const pluginDir = deps.pluginDir;
  const log = deps.log || function () {};
  let job = null;
  let status = { running: false, text: "", percent: null, error: "", outputPath: "", command: "" };

  function setStatus(changes) {
    status = Object.assign({}, status, changes);
  }

  function usableFrames(session) {
    return lib.framesForExport(session.manifest)
      .map(function (frame) { return Object.assign({}, frame, { path: path.join(session.dir, "frames", frame.file) }); })
      .filter(function (frame) { return isUsableJpeg(frame.path); });
  }

  function prepare(session, rawSettings) {
    const frames = usableFrames(session);
    if (frames.length === 0) throw new Error("This file has no usable frames yet.");
    const settings = lib.normalizeExportSettings(rawSettings, lib.ANCHORS);
    const layout = lib.computeLayout(frames, settings.resolution);
    const plan = lib.buildPlan(frames.length, settings);
    return { frames: frames, settings: settings, layout: layout, plan: plan, bitrate: lib.resolutionInfo(settings.resolution).bitrate };
  }

  // Resolves when ffmpeg finishes; rejects with a message if it fails or is cancelled.
  function start(session, rawSettings, outputPath) {
    if (job) return Promise.reject(new Error("An export is already running."));
    let prepared = null;
    try {
      prepared = prepare(session, rawSettings);
    } catch (error) {
      setStatus({ running: false, text: error.message, percent: null, error: error.message });
      return Promise.reject(error);
    }
    const workDir = path.join(session.dir, "export-temp");
    store.ensureFolder(workDir);
    const listPath = path.join(workDir, "frames.ffconcat");
    const partialPath = outputPath + ".partial";
    fs.writeFileSync(listPath, buildConcatList(prepared.frames, prepared.plan), "utf8");
    const args = buildFfmpegArgs(prepared.frames, prepared.plan, prepared.settings, prepared.layout, prepared.bitrate, listPath, partialPath);
    const ffmpegPath = findFfmpeg(pluginDir);
    const total = prepared.plan.totalCount;
    let errorTail = "";
    let lastProgressAt = 0;
    job = { cancelled: false, child: null };
    setStatus({ running: true, text: "Making the video...", percent: 0, error: "", outputPath: outputPath, command: "" });
    log("Export: " + ffmpegPath + " " + args.join(" "));

    return prepareFfmpeg(ffmpegPath).then(function () {
      return new Promise(function (resolve, reject) {
        const child = childProcess.spawn(ffmpegPath, args, { cwd: workDir });
        job.child = child;
        child.stdout.on("data", function (chunk) {
          const matches = String(chunk).match(/frame=(\d+)/g);
          if (!matches || Date.now() - lastProgressAt < PROGRESS_THROTTLE_MS) return;
          lastProgressAt = Date.now();
          const frame = Number(matches[matches.length - 1].slice(6));
          setStatus({ percent: Math.min(99, Math.round(100 * frame / total)), text: "Making the video... frame " + frame + " of " + total });
        });
        child.stderr.on("data", function (chunk) {
          errorTail = (errorTail + String(chunk)).slice(-4000);
        });
        child.on("error", function (error) {
          reject(new Error(error.code === "ENOENT"
            ? "ffmpeg wasn't found. Put it in the Generator plugin's bin folder."
            : "ffmpeg couldn't start: " + error.message));
        });
        child.on("close", function (code) {
          if (job && job.cancelled) reject(new Error("Export cancelled."));
          else if (code === 0) resolve();
          else reject(new Error("ffmpeg stopped with code " + code + ". " + errorTail.trim().split(/\r?\n/).slice(-3).join(" ")));
        });
      });
    }).then(function () {
      try {
        fs.unlinkSync(outputPath);
      } catch (error) {
        // Nothing to replace.
      }
      fs.renameSync(partialPath, outputPath);
      job = null;
      setStatus({ running: false, text: "Saved " + outputPath, percent: 100 });
      return outputPath;
    }, function (error) {
      try {
        fs.unlinkSync(partialPath);
      } catch (ignored) {
        // Never written.
      }
      job = null;
      setStatus({ running: false, text: error.message, percent: null, error: error.message });
      throw error;
    });
  }

  function cancel() {
    if (!job) return;
    job.cancelled = true;
    if (job.child) job.child.kill();
  }

  // Copies the usable frames into a folder as 000001.jpg, 000002.jpg, ... with no gaps (ffmpeg
  // stops reading at a gap), plus the ffmpeg command and, on Windows, make-video.bat.
  function exportImages(session, rawSettings, folder) {
    const prepared = prepare(session, rawSettings);
    store.ensureFolder(folder);
    prepared.frames.forEach(function (frame, index) {
      fs.writeFileSync(path.join(folder, lib.frameFileName(index + 1)), fs.readFileSync(frame.path));
    });
    const relative = lib.buildFfmpegCommand(prepared.frames.length, prepared.plan, prepared.settings, prepared.layout, prepared.bitrate);
    const full = lib.buildFfmpegCommand(prepared.frames.length, prepared.plan, prepared.settings, prepared.layout, prepared.bitrate, folder);
    fs.writeFileSync(path.join(folder, "ffmpeg-command.txt"), full + "\n", "utf8");
    if (isWindows()) fs.writeFileSync(path.join(folder, "make-video.bat"), lib.buildWindowsScript(relative), "utf8");
    setStatus({ running: false, text: "Saved " + prepared.frames.length + " pictures to " + folder, percent: null, error: "", command: full });
    return { count: prepared.frames.length, command: full };
  }

  return {
    cancel: cancel,
    exportImages: exportImages,
    isRunning: function () { return Boolean(job); },
    start: start,
    status: function () { return status; }
  };
}

module.exports = { buildConcatList: buildConcatList, buildFfmpegArgs: buildFfmpegArgs, createExporter: createExporter, findFfmpeg: findFfmpeg, fitFilter: fitFilter, isUsableJpeg: isUsableJpeg };
