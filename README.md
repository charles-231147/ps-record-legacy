# PS Record (legacy)

PS Record for older Photoshop: it records a timelapse while you paint and exports an MP4.
It works in **Photoshop CC 2017 (18.0) and later**, on Windows 10 or later and on Mac
(Intel and Apple Silicon).

> **Photoshop 2025 or newer?** Use the regular PS Record plugin instead. Don't install both in
> the same Photoshop: each one records on its own, so every frame is saved twice.

Status: **0.3.0.** Painting time was tested on Windows in Photoshop CC 2017. The rest was tested on Windows in Photoshop CC 2017, CC 2019 and 2026. The Mac build is
made and smoke-tested on GitHub's Macs but not yet tried in Photoshop on a Mac. See "Testing" below.

## How it works

It has two parts, and both must be installed:

- **Generator plugin** (`generator/ps-record-legacy`): runs inside Photoshop's Generator (its
  built-in Node.js add-on system). It counts canvas changes (Photoshop's `imageChanged` event)
  and captures the canvas as a stroke ends, so it never interrupts one, then saves the frame. It also makes the
  video, with the bundled ffmpeg. It starts with Photoshop, so it records with the panel closed.
- **Panel** (`cep`): the controls, in Window > Extensions > PS Record (legacy). It talks to the
  Generator plugin over a local connection (127.0.0.1 only, with a random key).

Frames are saved in the same layout as the regular PS Record, and each file carries the same ID
in its metadata. So a file started here can be continued in PS Record on Photoshop 2025 or later.
To share the frames, choose the same frames folder in both.

## Install

From a release download (`PS-Record-legacy-<version>-windows.zip` or `-mac.zip`):

1. Unzip it and quit Photoshop.
2. Run **Install.bat** (Windows) or right-click **Install.command** > Open (Mac). Pick the
   Photoshops to install into; see "Install and uninstall" below.
3. **Turn on Generator.** In Photoshop, open Preferences > Plug-ins and tick **Enable Generator**,
   then restart Photoshop.
4. Open Window > Extensions > PS Record (legacy).

`INSTALL.txt` in the download also explains installing by hand.

If the panel says the Generator plugin isn't running, check steps 2 and 3 and restart Photoshop.

## Where things are saved

- Settings and the default frames folder:
  - Windows: `%APPDATA%\PS Record Legacy\`
  - Mac: `~/Library/Application Support/PS Record Legacy/`
- Frames: `<frames folder>/sessions/<document name> (<session id>)/frames/000001.jpg, ...`, named
  the way PS Record 1.5 and later names them. A folder is found by the ID at the end of its name,
  so either plugin can rename it. Folders named by the ID alone are still found.

## Install and uninstall (release downloads)

Each download has an installer and an uninstaller: `Install.bat` / `Uninstall.bat` on Windows
(the PowerShell behind them is in `setup`), `Install.command` / `Uninstall.command` on Mac
(right-click > Open the first time). Run them with Photoshop closed. The scripts are in
`tools/installer`.

- **Install** lists every Photoshop it finds, oldest first, skipping ones older than CC 2017. It
  recommends those older than Photoshop 2025 (26), where the regular PS Record can't run, and asks
  which to use. It copies the Generator plugin into each (Windows asks for admin permission once;
  the Mac may ask for a password), replacing an older copy, and the panel into the user's CEP
  extensions folder, removing an all-users copy that would load next to it. Settings and
  timelapses stay. Enabling Generator in Photoshop's preferences is still up to the user.
- **Uninstall** removes the panel (user and all-users), the Generator plugin from every Photoshop it
  finds, and the plugin's settings. Recorded timelapses are kept unless you type `yes` when it
  asks; they may share a folder with the regular PS Record's.

Both treat a linked plugin folder (a junction or symlink, as in development) as a link: it's
removed, and what it points to stays. INSTALL.txt also explains installing by hand.

## Library

The Library section lists every timelapse in the frames folder, newest first, with its last frame,
frame count, size and dates, and warns when its file can't be found any more. Click a row for
Export, Folder (opens it in Explorer or Finder), Rename, Delete frames and Delete. Rename gives the
timelapse its own name for the Library, its folder and the suggested video name; it never renames
the PSD. Leave the name empty to go back to the file's name. Library changes pause capture while
they run. It works like the Library in PS Record 1.5, and the two read each other's names.

A session's folder follows its file: after Save As, or opening a file that was renamed, the folder
takes the new name, unless the Library gave it its own. No folder is renamed during an export.

## Painting time

The panel and the Library show how long you've painted on each file, as in PS Record 1.6. It counts
for every file you change, even with recording off, and pauses after 15 seconds without a change or
when you switch files. It's stored in the file's metadata, so save your file to keep it, and either
plugin carries on from the other's total. Two differences from the regular plugin:

- Photoshop being in the background doesn't stop the clock at once; the 15 seconds do.
- Undo brings back an older stored total, and Generator can't tell an undo from a stroke. The total
  is corrected within about a minute, so saving straight after an undo can lose a little more time.

## Video quality

Exports use constant quality (x264 CRF 18, and quantizer 12 for the final hold, which starts on a
keyframe), like PS Record 1.5.1, so slowly changing timelapses stay sharp. The resolution's bitrate
only caps rare, very busy frames (4x). Videos are standard limited-range BT.709 `yuv420p`, tagged
in the H.264 stream and the MP4.

## Differences from the regular PS Record

- "Every N history states" is "Every N canvas changes". It counts Photoshop's `imageChanged`
  events that change the picture.
- Frames are captured by Generator and saved by Photoshop's own JPEG converter.
- Videos are made by ffmpeg (H.264, MP4) instead of the WebView encoder.
- Turning recording on or off for a file is remembered by each plugin separately, in its own
  settings folder, not in the frames folder. A file switched off in one plugin can still record in
  the other; files neither plugin was told about follow each plugin's "record by default".

## ffmpeg

The release bundles ffmpeg in `ps-record-legacy/bin/`:

- Windows: `ffmpeg.exe` (64-bit, Windows 10 or later)
- Mac: `ffmpeg`, one universal binary for Intel and Apple Silicon (joined with `lipo`)

ffmpeg is licensed under the GPL (the build includes libx264). Each release must include ffmpeg's
licence text and a link to the source of the exact build. See `generator/ps-record-legacy/bin/README.md`.

While developing, the plugin falls back to an ffmpeg on the PATH if `bin/` is empty.

On Mac, the plugin removes the download quarantine flag from its ffmpeg before the first export.
The binary still needs to be at least ad-hoc signed (`codesign -s - ffmpeg`) to run on Apple Silicon.

## For developers

### Files

```
ps-record-legacy/
  cep/                          the panel (becomes com.tianyiwang.timelapse.legacy)
    CSXS/manifest.xml           CSXS 7 = Photoshop CC 2017 and later
    index.html, js/panel.js     plain ES5: CC 2017 panels run Chromium 41
    jsx/host.jsx                ExtendScript helpers: dialogs, finding the Generator plugin
    .debug                      developer only: DevTools on port 8098
  generator/ps-record-legacy/   the Generator plugin (Node 4 in CC 2017)
    main.js                     start-up, events, commands from the panel
    lib/shared.js               ES5 ports of the regular plugin's pure logic
    lib/capture.js              the capture loop
    lib/painting.js             painting time for every open file
    lib/link.js, jsx/link.jsx   the file's session ID and painting time in XMP
    lib/store.js                sessions, settings, recording choices on disk
    lib/exporter.js             MP4 export with ffmpeg, and the pictures + command fallback
    lib/server.js               local connection to the panel
  tests/
    legacy.test.js              run with CC 2017's Node to catch syntax it lacks
```

### Running the tests

```
"C:\Program Files\Adobe\Adobe Photoshop CC 2017\node.exe" tests\legacy.test.js
```

The export tests need `ffmpeg` and `ffprobe` on the PATH.

`lib/shared.js` ports pure logic from the regular PS Record plugin (not in this repository); the two
are kept in step by a parity test that lives with that plugin's source.

### Loading the panel unsigned (developers only)

Photoshop only loads unsigned panels in debug mode. Set `PlayerDebugMode` to `1` for CSXS 7
(CC 2017). Later versions use CSXS.8 to CSXS.12.

- Windows: `HKEY_CURRENT_USER\Software\Adobe\CSXS.7`, string value `PlayerDebugMode` = `1`
- Mac: `defaults write com.adobe.CSXS.7 PlayerDebugMode 1`

Releases are signed instead (below), so users don't need this.

On the test PC, CC 2017 ignored this flag in both HKCU and HKLM (its CEP log kept showing
`LogLevel : 1`). If that happens, sign the panel for development too:

```
powershell -ExecutionPolicy Bypass -File tools\sign-and-install.ps1 -ZXPSignCmd <path to ZXPSignCmd.exe> -Install
```

This signs a real copy of `cep` (links inside a signed panel make Photoshop reject it) into
`dist\PSRecordLegacy.zxp`, and installs it in `%APPDATA%\Adobe\CEP\extensions`. Run it again
after every panel change, because editing any signed file breaks the signature.

### Signing a release

Sign the panel with a self-signed certificate using Adobe's `ZXPSignCmd`:

```
ZXPSignCmd -selfSignedCert <country code> <state> <organisation> "PS Record" <password> cert.p12
ZXPSignCmd -sign cep PSRecordLegacy.zxp cert.p12 <password> -tsa http://timestamp.digicert.com
```

Unzip the signed `.zxp` (it's a zip file) into the `com.tianyiwang.timelapse.legacy` folder that
users copy. Leave `.debug` out of releases. Keep `cert.p12` and its password out of the repository.

### Release downloads

- `PS Record legacy - Windows.zip`: both folders, with `bin/ffmpeg.exe`
- `PS Record legacy - Mac.zip`: both folders, with the universal `bin/ffmpeg`

### Testing

Checked in Photoshop CC 2017 (18.0, Windows) on 2026-12-08:

- [x] Generator loads the plugin and it starts its local connection
- [x] The signed panel loads (self-signed, timestamped); the unsigned one doesn't, even in debug mode
- [x] The panel finds the Generator plugin
- [x] `imageChanged` fires for strokes (event keys: `version, timeStamp, count, id, layers`), and
      metadata-only events are ignored
- [x] Frames match the canvas (1890x1417 test document); a capture took about 0.6 s, of which
      about 0.3 s reading pixels
- [x] The session ID is written to XMP on CC 2017 (method "XMP", no XMP error)
- [x] Export through the plugin: H.264, 1920x1440, 127 frames as planned (8 frames + fade + hold)

Large canvas (6000x6000, transparent, CC 2017), 2026-12-13:

- [x] Scaled capture (1920x1920), transparent areas come out white, hidden layers are left out
- [x] One canvas read never got an answer from Photoshop; capture now gives up after 15 s, not 60 s
- [x] Reading pixels is the hitch you feel. Timed with the developer `benchmarkPixmap` command:
      Photoshop's default scaling ~500 ms, bilinear ~350 ms (looks the same, now used), nearest
      neighbour ~300 ms (jagged text). Colour conversion and cropping made no real difference.
- [x] The hitch was felt because capture ran 1–2 s after a stroke, often as the next one began.
      Capture now runs straight after the stroke-end event, as F_Record does
- [x] The layer list (~0.12 s) is now reused between ordinary strokes, and read again when an event
      shows layers added, removed, reordered, shown or hidden, or the canvas changed, and at least
      once a minute
- [x] Adding, hiding and showing a layer each made the list be read again (4 reads, 18 reuses);
      frames left out the hidden layer and brought it back when shown
- [x] Reordering layers, undo, and hiding/showing with the eye icons: each frame matched the canvas
- [x] Panel export: save dialog, progress, cancel (no `.partial` left), finished MP4; pictures +
      ffmpeg command and `make-video.bat`

- [x] CC 2019 (20.x) and 2026 (27.7): Generator loads the plugin, the panel connects, frames are
      captured and the session ID goes into XMP. On 2026 a 6000x6000 read took ~0.2 s
- [x] Moving a file: started in this plugin (2026, 21 frames), continued in the UXP plugin with the
      same frames folder (frames 22-24, folder renamed to "move-test (<ID>)"), then in CC 2017
      (frames 25-28 in the renamed folder, linked by "XMP read")

Not yet checked:

- [ ] Painting time in CC 2019 and 2026 (all checks passed in CC 2017 on 2026-12-24)
- [ ] Selection-only and layer-select events don't count as changes
- [ ] The panel's help text when Generator is off
- [ ] Mac: ffmpeg runs after download (quarantine), on Intel and Apple Silicon
