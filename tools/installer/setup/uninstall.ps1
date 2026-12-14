# Removes PS Record (legacy) from this computer: the panel, the Generator plugin from every
# Photoshop it finds, and the plugin's settings. Recorded timelapses (frames) are kept unless you
# choose to delete them. Run it with Uninstall.bat, with Photoshop closed.
#
# The test switches (-UserData, -ProgramFolders, -PhotoshopFolders, -FramesAnswer, -TestMode)
# let the tests run it against fake folders; -TestMode never elevates or checks for Photoshop.
param(
  [string]$UserData = $env:APPDATA,
  [string[]]$ProgramFolders = @(),
  [string[]]$PhotoshopFolders = @(),
  [ValidateSet("", "keep", "delete")][string]$FramesAnswer = "",
  [switch]$TestMode,
  [switch]$AdminPart
)
$ErrorActionPreference = "Stop"
$problems = New-Object System.Collections.ArrayList
. (Join-Path $PSScriptRoot "common.ps1")

function Get-AdminTargets {
  $targets = @()
  foreach ($photoshop in (Find-Photoshops -WithPlugin)) {
    $targets += Join-Path $photoshop.Path "Plug-ins\Generator\$pluginName"
  }
  $targets += Get-AllUsersPanelFolders
  return @($targets | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -Unique)
}

# ---- the part that needs administrator rights, run in its own elevated window ----
if ($AdminPart) {
  foreach ($target in (Get-AdminTargets)) { [void](Remove-Path $target) }
  if ($problems.Count -gt 0) { Write-Problems "These couldn't be removed:"; Start-Sleep -Seconds 5; exit 1 }
  exit 0
}

Write-Host "PS Record (legacy) uninstaller"
Write-Host ""
if (-not $TestMode -and (Test-PhotoshopRunning)) {
  Write-Host "Photoshop is running. Quit it, then run this again."
  exit 1
}

# ---- the panel and settings, in your own user folder ----
Write-Step "Removing the panel and settings..."
[void](Remove-Path (Join-Path $UserData "Adobe\CEP\extensions\$bundleId"))

$dataRoot = Join-Path $UserData "PS Record Legacy"
$framesRoots = @($dataRoot)
$settingsFile = Join-Path $dataRoot "settings.json"
if (Test-Path -LiteralPath $settingsFile) {
  try {
    $custom = (Get-Content -LiteralPath $settingsFile -Raw | ConvertFrom-Json).storageFolder
    if ($custom) { $framesRoots += $custom }
  } catch {
    # A damaged settings file names no other frames folder.
  }
}
$framesFolders = @($framesRoots | ForEach-Object { Join-Path $_ "sessions" } | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -Unique)

foreach ($name in @("settings.json", "recording-states.json")) { [void](Remove-Path (Join-Path $dataRoot $name)) }
Get-ChildItem -LiteralPath $dataRoot -Filter "generator-*.json" -ErrorAction SilentlyContinue | ForEach-Object { [void](Remove-Path $_.FullName) }

# ---- recorded timelapses ----
if ($framesFolders.Count -gt 0) {
  Write-Host ""
  Write-Host "Your recorded timelapses are in:"
  $framesFolders | ForEach-Object { Write-Host "  $_" }
  Write-Host "If the regular PS Record saves to the same folder, its timelapses are there too."
  $answer = $FramesAnswer
  while ($answer -eq "") {
    $typed = Read-Host "Delete them too? This can't be undone. Type yes to delete, or press Enter to keep them"
    if ($typed -eq "yes") { $answer = "delete" } elseif ($typed -eq "") { $answer = "keep" }
  }
  if ($answer -eq "delete") {
    foreach ($folder in $framesFolders) {
      [void](Remove-Path $folder)
      [void](Remove-Path (Join-Path (Split-Path -Parent $folder) "session-index.json"))
    }
  } else {
    Write-Host "Kept. Reinstalling finds them again; delete the folder yourself when you no longer need it."
  }
}
if ((Test-Path -LiteralPath $dataRoot) -and -not (Get-ChildItem -LiteralPath $dataRoot -Force)) { [void](Remove-Path $dataRoot) }

# ---- the Generator plugin and an all-users panel, in Program Files ----
$adminTargets = Get-AdminTargets
if ($adminTargets.Count -gt 0) {
  Write-Host ""
  Write-Step "Removing the Generator plugin from Photoshop..."
  if ($TestMode -or (Test-Admin)) {
    foreach ($target in $adminTargets) { [void](Remove-Path $target) }
  } else {
    Write-Host "  Windows will ask for permission, because these are in Program Files:"
    $adminTargets | ForEach-Object { Write-Host "    $_" }
    if (Invoke-Elevated $PSCommandPath @("-AdminPart")) {
      $left = @(Get-AdminTargets)
      if ($left.Count -gt 0) { $left | ForEach-Object { [void]$problems.Add($_) } }
      else { $adminTargets | ForEach-Object { Write-Host "  Removed $_" } }
    } else {
      $adminTargets | ForEach-Object { [void]$problems.Add("$_ (permission wasn't given)") }
    }
  }
}

Write-Host ""
if ($problems.Count -gt 0) { Write-Problems "Done, but these couldn't be removed. Delete them by hand:"; exit 1 }
Write-Host "PS Record (legacy) is uninstalled."
exit 0
