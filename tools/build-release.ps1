# Builds the two release downloads of PS Record (legacy) into legacy\dist:
#   PS-Record-legacy-<version>-windows.zip   (ffmpeg.exe)
#   PS-Record-legacy-<version>-mac.zip       (universal ffmpeg)
# plus the installer and uninstaller for each system (tools\installer). Needs Python 3 for the zips.
# Each holds the signed panel, the Generator plugin with its ffmpeg, the ffmpeg licence and
# source note, and INSTALL.txt. The panel is copied with DEV_TOOLS off before it is signed.
#
#   powershell -ExecutionPolicy Bypass -File legacy\tools\build-release.ps1 -ZXPSignCmd <path> `
#     -FfmpegWindows <folder with ffmpeg.exe> -FfmpegMac <folder with ffmpeg>
#
# The ffmpeg folders are the unzipped downloads of a ps-record-ffmpeg release (see bin\README.md).
param(
  [Parameter(Mandatory = $true)][string]$ZXPSignCmd,
  [Parameter(Mandatory = $true)][string]$FfmpegWindows,
  [Parameter(Mandatory = $true)][string]$FfmpegMac,
  [string]$TimestampUrl = "http://timestamp.digicert.com"
)
$ErrorActionPreference = "Stop"

$legacy = Split-Path -Parent $PSScriptRoot
$plugin = Join-Path $legacy "generator\ps-record-legacy"
$version = (Get-Content (Join-Path $plugin "package.json") -Raw | ConvertFrom-Json).version
$dist = Join-Path $legacy "dist"
$work = Join-Path ([IO.Path]::GetTempPath()) ("psr-legacy-release-" + [Guid]::NewGuid().ToString("N"))
$bundleId = "com.tianyiwang.timelapse.legacy"
$sourceNote = Join-Path $plugin "bin\ffmpeg-SOURCE.txt"

foreach ($required in @((Join-Path $FfmpegWindows "ffmpeg.exe"), (Join-Path $FfmpegWindows "ffmpeg-LICENSE.txt"), (Join-Path $FfmpegMac "ffmpeg"), (Join-Path $FfmpegMac "ffmpeg-LICENSE.txt"), $sourceNote)) {
  if (-not (Test-Path $required)) { throw "Missing $required" }
}
New-Item -ItemType Directory -Force $dist, $work | Out-Null

# ---- the signed panel, once for both ----
$panel = Join-Path $work "panel\$bundleId"
New-Item -ItemType Directory -Force $panel | Out-Null
robocopy (Join-Path $legacy "cep") $panel /E /XJ /XD META-INF /XF .debug /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "Copying the panel failed (robocopy $LASTEXITCODE)" }
$panelJs = Join-Path $panel "js\panel.js"
$text = [IO.File]::ReadAllText($panelJs)
if ($text -notmatch "var DEV_TOOLS = true;") { throw "panel.js has no 'var DEV_TOOLS = true;' line to switch off" }
[IO.File]::WriteAllText($panelJs, $text.Replace("var DEV_TOOLS = true;", "var DEV_TOOLS = false;"))
$cert = Join-Path $legacy "signing\cert.p12"
$password = (Get-Content (Join-Path $legacy "signing\cert-password.txt") -Raw).Trim()
$zxp = Join-Path $work "panel.zxp"
& $ZXPSignCmd -sign $panel $zxp $cert $password -tsa $TimestampUrl
if ($LASTEXITCODE -ne 0) { throw "Signing failed" }
& $ZXPSignCmd -verify $zxp
if ($LASTEXITCODE -ne 0) { throw "The signed panel didn't verify" }
$signedPanel = Join-Path $work "signed\$bundleId"
$zip = "$zxp.zip"
Copy-Item $zxp $zip
Expand-Archive -Path $zip -DestinationPath $signedPanel

function New-Download($name, $ffmpegFolder, $ffmpegFile, $setupFiles, $installText) {
  $root = Join-Path $work $name
  New-Item -ItemType Directory -Force $root | Out-Null
  Copy-Item $signedPanel (Join-Path $root $bundleId) -Recurse
  $target = Join-Path $root "ps-record-legacy"
  robocopy $plugin $target /E /XJ /XD bin /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "Copying the Generator plugin failed (robocopy $LASTEXITCODE)" }
  $bin = Join-Path $target "bin"
  New-Item -ItemType Directory -Force $bin | Out-Null
  Copy-Item (Join-Path $ffmpegFolder $ffmpegFile) $bin
  Copy-Item (Join-Path $ffmpegFolder "ffmpeg-LICENSE.txt") $bin
  Copy-Item $sourceNote $bin
  foreach ($file in $setupFiles) {
    $to = Join-Path $root $file
    New-Item -ItemType Directory -Force (Split-Path -Parent $to) | Out-Null
    Copy-Item (Join-Path $PSScriptRoot "installer\$file") $to
  }
  [IO.File]::WriteAllText((Join-Path $root "INSTALL.txt"), $installText.Replace("`r`n", "`n").Replace("`n", "`r`n"))
  $out = Join-Path $dist "PS-Record-legacy-$version-$name.zip"
  if (Test-Path $out) { Remove-Item $out }
  & python (Join-Path $PSScriptRoot "make-zip.py") $root $out ffmpeg Install.command Uninstall.command
  if ($LASTEXITCODE -ne 0) { throw "Zipping $name failed" }
  Write-Host ("{0}  {1:N1} MB" -f $out, ((Get-Item $out).Length / 1MB))
}

$common = @"
PS Record (legacy) $version, for Photoshop CC 2017 (18.0) and later.
Free, with limited support. Don't install it next to the regular PS Record in the same Photoshop:
each records on its own, so every frame would be saved twice.

ffmpeg is included in ps-record-legacy/bin, under the GNU GPL (see ffmpeg-LICENSE.txt there, and
ffmpeg-SOURCE.txt for its exact source code).
"@

New-Download "windows" $FfmpegWindows "ffmpeg.exe" @("Install.bat", "Uninstall.bat", "setup\install.ps1", "setup\uninstall.ps1", "setup\common.ps1") (@"
$common

Install (Windows 10 or later)
1. Unzip this whole folder, and quit Photoshop.
2. Double-click Install.bat. It lists the Photoshops it finds; press Enter for the recommended ones,
   or type their numbers. Windows asks for permission, because Photoshop is in Program Files.
   If Windows says it protected your PC, click More info, then Run anyway.
3. In each Photoshop you chose: Edit > Preferences > Plug-ins, tick "Enable Generator", and restart
   Photoshop. Then open Window > Extensions > PS Record (legacy).
Running Install.bat again updates an older version; your settings and timelapses stay.

Install by hand instead
1. Copy the ps-record-legacy folder into Photoshop's Plug-ins\Generator folder, for example
   C:\Program Files\Adobe\Adobe Photoshop CC 2017\Plug-ins\Generator\
   (create the Generator folder if it isn't there).
2. Copy the $bundleId folder into
   %APPDATA%\Adobe\CEP\extensions\
   (paste that into File Explorer's address bar; create the folders if they aren't there).
3. Do step 3 above.

Uninstall
Quit Photoshop, then double-click Uninstall.bat (keep this folder, or download it again). It removes
the panel and the Generator plugin from every Photoshop it finds (Windows asks for permission for
Program Files), and the plugin's settings. It asks before deleting your recorded timelapses, and
keeps them unless you type yes.
"@)

New-Download "mac" $FfmpegMac "ffmpeg" @("Install.command", "Uninstall.command") (@"
$common

Install (macOS, Intel or Apple Silicon)
1. Unzip this folder, and quit Photoshop.
2. Right-click Install.command and choose Open (macOS asks the first time, because it isn't from
   the App Store). It lists the Photoshops it finds; press Return for the recommended ones, or type
   their numbers. It may ask for your Mac password.
3. In each Photoshop you chose: Photoshop > Preferences > Plug-ins, tick "Enable Generator", and
   restart Photoshop. Then open Window > Extensions > PS Record (legacy).
Running Install.command again updates an older version; your settings and timelapses stay.

Install by hand instead
1. Copy the ps-record-legacy folder into Photoshop's Plug-ins/Generator folder, for example
   /Applications/Adobe Photoshop CC 2017/Plug-ins/Generator/
   (create the Generator folder if it isn't there).
2. Copy the $bundleId folder into
   ~/Library/Application Support/Adobe/CEP/extensions/
   (in Finder, Go > Go to Folder; create the folders if they aren't there).
3. Do step 3 above.

Uninstall
Quit Photoshop, then right-click Uninstall.command and choose Open (keep this folder, or download it
again). It removes the panel and the Generator plugin from every Photoshop in Applications (it may
ask for your Mac password), and the plugin's settings. It asks before deleting your recorded
timelapses, and keeps them unless you type yes.
"@)

Remove-Item $work -Recurse -Force
