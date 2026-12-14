# Signs the legacy panel (legacy\cep) and, with -Install, installs the signed copy for this user.
# A signature covers every file, so run this again after any change to the panel.
#
#   powershell -ExecutionPolicy Bypass -File legacy\tools\sign-and-install.ps1 -ZXPSignCmd <path> -Install
#   ... -Release   leaves out .debug, for a release build
#
# Needs Adobe's ZXPSignCmd (github.com/Adobe-CEP/CEP-Resources, ZXPSignCMD/4.1.3/x64), and the
# certificate in legacy\signing (cert.p12 + cert-password.txt). Keep that folder private.
param(
  [Parameter(Mandatory = $true)][string]$ZXPSignCmd,
  [switch]$Install,
  [switch]$Release,
  [string]$TimestampUrl = "http://timestamp.digicert.com"
)
$ErrorActionPreference = "Stop"

$legacy = Split-Path -Parent $PSScriptRoot
$source = Join-Path $legacy "cep"
$signing = Join-Path $legacy "signing"
$dist = Join-Path $legacy "dist"
$bundleId = "com.tianyiwang.timelapse.legacy"
$zxp = Join-Path $dist "PSRecordLegacy.zxp"
$staging = Join-Path ([IO.Path]::GetTempPath()) ("psr-legacy-sign-" + [Guid]::NewGuid().ToString("N"))

$cert = Join-Path $signing "cert.p12"
$password = (Get-Content (Join-Path $signing "cert-password.txt") -Raw).Trim()

# A real copy: links inside a signed extension make Photoshop reject it.
New-Item -ItemType Directory -Force $staging, $dist | Out-Null
robocopy $source $staging /E /XJ /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "Copying the panel failed (robocopy $LASTEXITCODE)" }
if ($Release) { Remove-Item (Join-Path $staging ".debug") -ErrorAction SilentlyContinue }
Remove-Item (Join-Path $staging "META-INF") -Recurse -Force -ErrorAction SilentlyContinue

if (Test-Path $zxp) { Remove-Item $zxp }
& $ZXPSignCmd -sign $staging $zxp $cert $password -tsa $TimestampUrl
if ($LASTEXITCODE -ne 0) { throw "Signing failed" }
& $ZXPSignCmd -verify $zxp -certinfo
if ($LASTEXITCODE -ne 0) { throw "The signed file didn't verify" }
Remove-Item $staging -Recurse -Force
Write-Host "Signed: $zxp"

if ($Install) {
  $target = Join-Path $env:APPDATA "Adobe\CEP\extensions\$bundleId"
  $old = "$target.old-" + [Guid]::NewGuid().ToString("N")
  if (Test-Path $target) {
    $item = Get-Item $target -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      # A link (from development): remove only the link, never what it points to.
      cmd /c rmdir "$target" | Out-Null
    } else {
      # Moved aside in one step: if Photoshop has a file open, this fails and nothing is touched.
      try { Rename-Item $target (Split-Path -Leaf $old) -ErrorAction Stop }
      catch { throw "The installed panel is in use. Quit Photoshop, then run this again. ($($_.Exception.Message))" }
    }
  }
  $zip = Join-Path ([IO.Path]::GetTempPath()) ("psr-legacy-" + [Guid]::NewGuid().ToString("N") + ".zip")
  Copy-Item $zxp $zip
  Expand-Archive -Path $zip -DestinationPath $target
  Remove-Item $zip
  if (Test-Path $old) { Remove-Item $old -Recurse -Force }
  Write-Host "Installed: $target (restart Photoshop to load it)"
}
