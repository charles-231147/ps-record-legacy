# Shared by install.ps1 and uninstall.ps1. Dot-source it after setting $PhotoshopFolders (test
# override) and $problems (an ArrayList).

$bundleId = "com.tianyiwang.timelapse.legacy"
$pluginName = "ps-record-legacy"
# Photoshop 26 (2025) and later can run the regular PS Record instead.
$regularFromVersion = 26

function Write-Step($text) { Write-Host $text }

# A junction or link is removed by itself; what it points to stays.
function Remove-Path($target, [switch]$Quiet) {
  if (-not (Test-Path -LiteralPath $target)) { return $false }
  try {
    $item = Get-Item -LiteralPath $target -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      if ($item.PSIsContainer) { [IO.Directory]::Delete($target, $false) } else { [IO.File]::Delete($target) }
    } else {
      Remove-Item -LiteralPath $target -Recurse -Force
    }
    if (-not $Quiet) { Write-Step "  Removed $target" }
    return $true
  } catch {
    [void]$problems.Add("$target ($($_.Exception.Message))")
    return $false
  }
}

function Test-Admin {
  $identity = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  return $identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Test-PhotoshopRunning {
  return [bool](Get-Process -Name "Photoshop" -ErrorAction SilentlyContinue)
}

# Photoshop's major version from Photoshop.exe (18 is CC 2017), or $null if it can't be read.
function Get-PhotoshopVersion($folder) {
  $exe = Join-Path $folder "Photoshop.exe"
  if (Test-Path -LiteralPath $exe) {
    $major = (Get-Item -LiteralPath $exe).VersionInfo.FileMajorPart
    if ($major -gt 0) { return [int]$major }
  }
  # Test folders carry a version.txt instead.
  $fake = Join-Path $folder "version.txt"
  if (Test-Path -LiteralPath $fake) { return [int](Get-Content -LiteralPath $fake -Raw).Trim() }
  return $null
}

# Every Photoshop install, oldest first: the usual folders, plus what Photoshop wrote in the
# registry. Each is @{ Path; Name; Version }. With -WithPlugin, a folder left behind by an
# uninstalled Photoshop (no Photoshop.exe) still counts if it has the plugin, so it can be removed.
function Find-Photoshops([switch]$WithPlugin) {
  $folders = @{}
  if ($PhotoshopFolders.Count -gt 0) {
    $PhotoshopFolders | ForEach-Object { $folders[$_.TrimEnd("\")] = $true }
  } else {
    foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramW6432)) {
      if (-not $base) { continue }
      Get-ChildItem -LiteralPath (Join-Path $base "Adobe") -Directory -Filter "Adobe Photoshop*" -ErrorAction SilentlyContinue |
        ForEach-Object { $folders[$_.FullName.TrimEnd("\")] = $true }
    }
    foreach ($key in @("HKLM:\SOFTWARE\Adobe\Photoshop", "HKLM:\SOFTWARE\WOW6432Node\Adobe\Photoshop")) {
      Get-ChildItem $key -ErrorAction SilentlyContinue | ForEach-Object {
        $appPath = (Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue).ApplicationPath
        if ($appPath -and (Test-Path -LiteralPath $appPath)) { $folders[$appPath.TrimEnd("\")] = $true }
      }
    }
  }
  $found = @()
  foreach ($folder in $folders.Keys) {
    $isPhotoshop = (Test-Path -LiteralPath (Join-Path $folder "Photoshop.exe")) -or (Test-Path -LiteralPath (Join-Path $folder "version.txt"))
    $hasPlugin = Test-Path -LiteralPath (Join-Path $folder "Plug-ins\Generator\$pluginName")
    if (-not $isPhotoshop -and -not ($WithPlugin -and $hasPlugin)) { continue }
    $found += New-Object PSObject -Property @{ Path = $folder; Name = (Split-Path -Leaf $folder); Version = (Get-PhotoshopVersion $folder) }
  }
  return @($found | Sort-Object @{ Expression = { if ($_.Version) { $_.Version } else { 999 } } }, Name)
}

function Get-AllUsersPanelFolders {
  $programs = $ProgramFolders
  if ($programs.Count -eq 0) { $programs = @(${env:ProgramFiles(x86)}, $env:ProgramFiles) | Where-Object { $_ } | Select-Object -Unique }
  return @($programs | ForEach-Object { Join-Path $_ "Common Files\Adobe\CEP\extensions\$bundleId" })
}

# Runs this script again as administrator with the given arguments, and waits. Returns $false if
# permission wasn't given.
function Invoke-Elevated($scriptPath, [string[]]$arguments) {
  try {
    $all = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$scriptPath`"") + $arguments
    Start-Process powershell -Verb RunAs -Wait -ArgumentList $all | Out-Null
    return $true
  } catch {
    return $false
  }
}

function Write-Problems($heading) {
  Write-Host ""
  Write-Host $heading
  $problems | ForEach-Object { Write-Host "  $_" }
}
