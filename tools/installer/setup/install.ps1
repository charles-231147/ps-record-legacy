# Installs PS Record (legacy) from the unzipped download: the Generator plugin into the Photoshops
# you choose, and the panel for your Windows user. An older install is replaced; settings and
# recorded timelapses stay. Run it with Install.bat, with Photoshop closed.
#
# The test switches (-UserData, -ProgramFolders, -PhotoshopFolders, -Choice, -TestMode) let the
# tests run it against fake folders; -TestMode never elevates or checks for Photoshop.
# -Choice is "recommended", "all", or numbers from the list such as "1,3".
param(
  [string]$UserData = $env:APPDATA,
  [string[]]$ProgramFolders = @(),
  [string[]]$PhotoshopFolders = @(),
  [string]$Choice = "",
  [switch]$TestMode,
  [string]$AdminPlan = ""
)
$ErrorActionPreference = "Stop"
$problems = New-Object System.Collections.ArrayList
. (Join-Path $PSScriptRoot "common.ps1")

$source = Split-Path -Parent $PSScriptRoot
$sourcePlugin = Join-Path $source $pluginName
$sourcePanel = Join-Path $source $bundleId
$minimumVersion = 18

function Copy-Folder($from, $to) {
  try {
    Copy-Item -LiteralPath $from -Destination $to -Recurse -Force
    # Files from a downloaded zip are marked as from the internet; the installed copy needn't be.
    Get-ChildItem -LiteralPath $to -Recurse -File | Unblock-File -ErrorAction SilentlyContinue
    return $true
  } catch {
    [void]$problems.Add("$to ($($_.Exception.Message))")
    return $false
  }
}

# Puts the plugin into each chosen Photoshop, and removes all-users copies of the panel, which
# would otherwise load next to (or instead of) the per-user one.
function Install-ProgramFiles($photoshopPaths) {
  foreach ($photoshop in $photoshopPaths) {
    $generator = Join-Path $photoshop "Plug-ins\Generator"
    $target = Join-Path $generator $pluginName
    try {
      New-Item -ItemType Directory -Force $generator | Out-Null
    } catch {
      [void]$problems.Add("$generator ($($_.Exception.Message))")
      continue
    }
    if ((Test-Path -LiteralPath $target) -and -not (Remove-Path $target -Quiet)) { continue }
    [void](Copy-Folder $sourcePlugin $target)
  }
  foreach ($panel in (Get-AllUsersPanelFolders)) { [void](Remove-Path $panel -Quiet) }
}

function Get-InstalledVersion($photoshop) {
  $package = Join-Path $photoshop "Plug-ins\Generator\$pluginName\package.json"
  if (-not (Test-Path -LiteralPath $package)) { return $null }
  try { return (Get-Content -LiteralPath $package -Raw | ConvertFrom-Json).version } catch { return $null }
}

# ---- the part that needs administrator rights, run in its own elevated window ----
if ($AdminPlan) {
  $plan = Get-Content -LiteralPath $AdminPlan -Raw | ConvertFrom-Json
  Install-ProgramFiles @($plan.photoshops)
  if ($problems.Count -gt 0) { Write-Problems "These couldn't be installed:"; Start-Sleep -Seconds 5; exit 1 }
  exit 0
}

$version = $null
try { $version = (Get-Content -LiteralPath (Join-Path $sourcePlugin "package.json") -Raw | ConvertFrom-Json).version } catch { }
Write-Host "PS Record (legacy) $version installer"
Write-Host ""
if (-not $version -or -not (Test-Path -LiteralPath (Join-Path $sourcePanel "CSXS\manifest.xml"))) {
  Write-Host "The ps-record-legacy and $bundleId folders must be next to Install.bat."
  Write-Host "Unzip the whole download first (don't run it from inside the zip), then run Install.bat again."
  exit 1
}
if (-not $TestMode -and (Test-PhotoshopRunning)) {
  Write-Host "Photoshop is running. Quit it, then run this again."
  exit 1
}

# ---- which Photoshops ----
$all = @(Find-Photoshops)
$tooOld = @($all | Where-Object { $_.Version -and $_.Version -lt $minimumVersion })
$photoshops = @($all | Where-Object { -not $_.Version -or $_.Version -ge $minimumVersion })
if ($tooOld.Count -gt 0) {
  Write-Host "Too old for PS Record (legacy), which needs Photoshop CC 2017 or later:"
  $tooOld | ForEach-Object { Write-Host "  $($_.Name)" }
  Write-Host ""
}
if ($photoshops.Count -eq 0) {
  Write-Host "No Photoshop CC 2017 or later was found in Program Files."
  Write-Host "See INSTALL.txt to install by hand into a Photoshop somewhere else."
  exit 1
}
$recommended = @($photoshops | Where-Object { $_.Version -and $_.Version -lt $regularFromVersion })
if ($recommended.Count -eq 0) { $recommended = $photoshops }

Write-Host "Photoshop found:"
for ($i = 0; $i -lt $photoshops.Count; $i += 1) {
  $photoshop = $photoshops[$i]
  $notes = @()
  if ($recommended -contains $photoshop) { $notes += "recommended" }
  if ($photoshop.Version -ge $regularFromVersion) { $notes += "the regular PS Record also works here; don't install both" }
  $installed = Get-InstalledVersion $photoshop.Path
  if ($installed) { $notes += "has $installed, which will be replaced" }
  $label = "  {0}. {1}" -f ($i + 1), $photoshop.Name
  if ($notes.Count -gt 0) { $label += " (" + ($notes -join "; ") + ")" }
  Write-Host $label
}
Write-Host ""

$chosen = $null
$answer = $Choice
while ($null -eq $chosen) {
  if ($answer -eq "") {
    $answer = Read-Host "Install into which? Press Enter for the recommended ones, type all, or numbers like 1 3"
    if ($answer.Trim() -eq "") { $answer = "recommended" }
  }
  $answer = $answer.Trim().ToLowerInvariant()
  if ($answer -eq "recommended") { $chosen = $recommended }
  elseif ($answer -eq "all") { $chosen = $photoshops }
  else {
    $numbers = @($answer -split "[\s,]+" | Where-Object { $_ -ne "" })
    $valid = $numbers.Count -gt 0
    foreach ($number in $numbers) {
      $n = 0
      if (-not [int]::TryParse($number, [ref]$n) -or $n -lt 1 -or $n -gt $photoshops.Count) { $valid = $false }
    }
    if ($valid) { $chosen = @($numbers | ForEach-Object { [int]$_ } | Sort-Object -Unique | ForEach-Object { $photoshops[$_ - 1] }) }
    elseif ($Choice -ne "") { Write-Host "Not a valid choice: $Choice"; exit 1 }
    else { Write-Host "Type numbers from the list, all, or just press Enter."; $answer = "" }
  }
}
$chosenPaths = @($chosen | ForEach-Object { $_.Path })

# ---- the panel, for your Windows user ----
Write-Host ""
Write-Step "Installing the panel..."
$extensions = Join-Path $UserData "Adobe\CEP\extensions"
$panelTarget = Join-Path $extensions $bundleId
New-Item -ItemType Directory -Force $extensions | Out-Null
if ((-not (Test-Path -LiteralPath $panelTarget) -or (Remove-Path $panelTarget -Quiet)) -and (Copy-Folder $sourcePanel $panelTarget)) {
  Write-Step "  $panelTarget"
}

# ---- the Generator plugin, in Program Files ----
Write-Host ""
Write-Step "Installing the Generator plugin..."
if ($TestMode -or (Test-Admin)) {
  Install-ProgramFiles $chosenPaths
} else {
  Write-Host "  Windows will ask for permission, because Photoshop is in Program Files."
  $planFile = Join-Path ([IO.Path]::GetTempPath()) ("psr-legacy-install-" + [Guid]::NewGuid().ToString("N") + ".json")
  [IO.File]::WriteAllText($planFile, (@{ photoshops = $chosenPaths } | ConvertTo-Json))
  $allowed = Invoke-Elevated $PSCommandPath @("-AdminPlan", "`"$planFile`"")
  Remove-Item -LiteralPath $planFile -ErrorAction SilentlyContinue
  if (-not $allowed) {
    Write-Host ""
    Write-Host "The Generator plugin wasn't installed, because Windows' permission wasn't given."
    Write-Host "Run Install.bat again and click Yes when Windows asks."
    exit 1
  }
}
foreach ($path in $chosenPaths) {
  $installed = Get-InstalledVersion $path
  if ($installed -eq $version) { Write-Step "  $(Join-Path $path "Plug-ins\Generator\$pluginName")" }
  elseif ($problems.Count -eq 0 -or -not ($problems -match [regex]::Escape($path))) { [void]$problems.Add("$path (the plugin isn't there after installing)") }
}

if ($problems.Count -gt 0) {
  Write-Problems "Something went wrong:"
  Write-Host ""
  Write-Host "Run Install.bat again, or see INSTALL.txt to install by hand."
  exit 1
}
Write-Host ""
Write-Host "PS Record (legacy) $version is installed. Next, in each Photoshop you chose:"
Write-Host "  1. Edit > Preferences > Plug-ins: tick Enable Generator (once), then restart Photoshop."
Write-Host "  2. Window > Extensions > PS Record (legacy)."
exit 0
