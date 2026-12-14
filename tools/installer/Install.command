#!/bin/bash
# Installs PS Record (legacy) from the unzipped download: the Generator plugin into the Photoshops
# you choose, and the panel for your Mac user. An older install is replaced; settings and recorded
# timelapses stay. Right-click it and choose Open (the first time), with Photoshop closed.
#
# For tests: PSR_HOME, PSR_APPLICATIONS, PSR_SYSTEM_LIBRARY and PSR_CHOICE ("recommended", "all",
# or numbers like "1 3") point it at fake folders; PSR_TEST_MODE=1 skips the Photoshop check and sudo.
# A test Photoshop folder carries a version.txt instead of an app.

BUNDLE_ID="com.tianyiwang.timelapse.legacy"
PLUGIN_NAME="ps-record-legacy"
MINIMUM_VERSION=18
REGULAR_FROM_VERSION=26
SOURCE="$(cd "$(dirname "$0")" && pwd)"
USER_HOME="${PSR_HOME:-$HOME}"
APPLICATIONS="${PSR_APPLICATIONS:-/Applications}"
SYSTEM_LIBRARY="${PSR_SYSTEM_LIBRARY:-/Library}"
PROBLEMS=()

# Runs a command, and again with sudo if it wasn't allowed.
run() {
  "$@" 2>/dev/null && return 0
  [ "$PSR_TEST_MODE" = "1" ] && return 1
  sudo "$@"
}

remove_path() {
  local target="$1"
  [ -e "$target" ] || [ -L "$target" ] || return 0
  # A symlink is removed by itself; what it points to stays.
  if [ -L "$target" ]; then run rm -f "$target"; else run rm -rf "$target"; fi
  [ -e "$target" ] || [ -L "$target" ] && return 1
  return 0
}

copy_folder() {
  local from="$1" to="$2"
  run mkdir -p "$(dirname "$to")" && run cp -R "$from" "$to" || { PROBLEMS+=("$to (couldn't copy)"); return 1; }
  # A downloaded file is quarantined; the installed copy needn't be. ffmpeg must stay executable.
  run xattr -dr com.apple.quarantine "$to" 2>/dev/null
  [ -f "$to/bin/ffmpeg" ] && run chmod 755 "$to/bin/ffmpeg"
  return 0
}

version_of() {
  local folder="$1" app plist value
  if [ -f "$folder/version.txt" ]; then cat "$folder/version.txt"; return; fi
  for app in "$folder"/Adobe\ Photoshop*.app; do
    plist="$app/Contents/Info.plist"
    [ -f "$plist" ] || continue
    value=$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$plist" 2>/dev/null)
    [ -n "$value" ] && { echo "${value%%.*}"; return; }
  done
  echo ""
}

installed_version() {
  local package="$1/Plug-ins/Generator/$PLUGIN_NAME/package.json"
  [ -f "$package" ] && sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$package" | head -1
}

VERSION=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$SOURCE/$PLUGIN_NAME/package.json" 2>/dev/null | head -1)
echo "PS Record (legacy) $VERSION installer"
echo
if [ -z "$VERSION" ] || [ ! -f "$SOURCE/$BUNDLE_ID/CSXS/manifest.xml" ]; then
  echo "The $PLUGIN_NAME and $BUNDLE_ID folders must be next to Install.command."
  echo "Unzip the whole download first, then run Install.command again."
  exit 1
fi
if [ "$PSR_TEST_MODE" != "1" ] && pgrep -f "Adobe Photoshop.*/Contents/MacOS/" >/dev/null 2>&1; then
  echo "Photoshop is running. Quit it, then run this again."
  exit 1
fi

# ---- which Photoshops ----
PHOTOSHOPS=(); VERSIONS=(); TOO_OLD=()
# Oldest first; an unknown version goes last.
SORTED=$(for folder in "$APPLICATIONS"/Adobe\ Photoshop*; do
  [ -d "$folder" ] || continue
  # A folder left behind by an uninstalled Photoshop has no app in it.
  ls "$folder"/Adobe\ Photoshop*.app >/dev/null 2>&1 || [ -f "$folder/version.txt" ] || continue
  v=$(version_of "$folder")
  printf '%s\t%s\n' "${v:-999}" "$folder"
done | sort -n -k1,1)
while IFS=$'\t' read -r v folder; do
  [ -n "$folder" ] || continue
  [ "$v" = "999" ] && v=""
  if [ -n "$v" ] && [ "$v" -lt "$MINIMUM_VERSION" ] 2>/dev/null; then TOO_OLD+=("$(basename "$folder")"); continue; fi
  PHOTOSHOPS+=("$folder"); VERSIONS+=("$v")
done <<< "$SORTED"
if [ ${#TOO_OLD[@]} -gt 0 ]; then
  echo "Too old for PS Record (legacy), which needs Photoshop CC 2017 or later:"
  for name in "${TOO_OLD[@]}"; do echo "  $name"; done
  echo
fi
if [ ${#PHOTOSHOPS[@]} -eq 0 ]; then
  echo "No Photoshop CC 2017 or later was found in $APPLICATIONS."
  echo "See INSTALL.txt to install by hand into a Photoshop somewhere else."
  exit 1
fi
RECOMMENDED=()
for i in "${!PHOTOSHOPS[@]}"; do
  v="${VERSIONS[$i]}"
  if [ -n "$v" ] && [ "$v" -lt "$REGULAR_FROM_VERSION" ]; then RECOMMENDED+=("$i"); fi
done
[ ${#RECOMMENDED[@]} -eq 0 ] && RECOMMENDED=("${!PHOTOSHOPS[@]}")

echo "Photoshop found:"
for i in "${!PHOTOSHOPS[@]}"; do
  notes=""
  case " ${RECOMMENDED[*]} " in *" $i "*) notes="recommended";; esac
  v="${VERSIONS[$i]}"
  if [ -n "$v" ] && [ "$v" -ge "$REGULAR_FROM_VERSION" ]; then notes="${notes:+$notes; }the regular PS Record also works here; don't install both"; fi
  old=$(installed_version "${PHOTOSHOPS[$i]}")
  [ -n "$old" ] && notes="${notes:+$notes; }has $old, which will be replaced"
  echo "  $((i + 1)). $(basename "${PHOTOSHOPS[$i]}")${notes:+ ($notes)}"
done
echo

CHOSEN=()
ANSWER="$PSR_CHOICE"
while [ ${#CHOSEN[@]} -eq 0 ]; do
  if [ -z "$ANSWER" ]; then
    read -r -p "Install into which? Press Return for the recommended ones, type all, or numbers like 1 3: " ANSWER
    [ -z "$ANSWER" ] && ANSWER="recommended"
  fi
  case "$ANSWER" in
    recommended) CHOSEN=("${RECOMMENDED[@]}") ;;
    all) CHOSEN=("${!PHOTOSHOPS[@]}") ;;
    *)
      valid=1; picks=()
      for n in $(echo "$ANSWER" | tr ',' ' '); do
        case "$n" in ''|*[!0-9]*) valid=0; continue;; esac
        if [ "$n" -lt 1 ] || [ "$n" -gt ${#PHOTOSHOPS[@]} ]; then valid=0; continue; fi
        case " ${picks[*]} " in *" $((n - 1)) "*) ;; *) picks+=("$((n - 1))");; esac
      done
      if [ $valid -eq 1 ] && [ ${#picks[@]} -gt 0 ]; then CHOSEN=("${picks[@]}")
      elif [ -n "$PSR_CHOICE" ]; then echo "Not a valid choice: $PSR_CHOICE"; exit 1
      else echo "Type numbers from the list, all, or just press Return."; ANSWER=""
      fi ;;
  esac
done

# ---- the panel, for your Mac user (an all-users copy would load next to it, so it goes) ----
echo
echo "Installing the panel..."
PANEL_TARGET="$USER_HOME/Library/Application Support/Adobe/CEP/extensions/$BUNDLE_ID"
remove_path "$SYSTEM_LIBRARY/Application Support/Adobe/CEP/extensions/$BUNDLE_ID" || PROBLEMS+=("$SYSTEM_LIBRARY/Application Support/Adobe/CEP/extensions/$BUNDLE_ID (couldn't remove the older all-users copy)")
if remove_path "$PANEL_TARGET"; then
  copy_folder "$SOURCE/$BUNDLE_ID" "$PANEL_TARGET" && echo "  $PANEL_TARGET"
else
  PROBLEMS+=("$PANEL_TARGET (couldn't replace the older copy)")
fi

# ---- the Generator plugin ----
echo
echo "Installing the Generator plugin (your Mac password may be needed)..."
for i in "${CHOSEN[@]}"; do
  target="${PHOTOSHOPS[$i]}/Plug-ins/Generator/$PLUGIN_NAME"
  if ! remove_path "$target"; then PROBLEMS+=("$target (couldn't replace the older copy)"); continue; fi
  copy_folder "$SOURCE/$PLUGIN_NAME" "$target" || continue
  if [ "$(installed_version "${PHOTOSHOPS[$i]}")" = "$VERSION" ]; then echo "  $target"
  else PROBLEMS+=("$target (the plugin isn't there after installing)"); fi
done

echo
if [ ${#PROBLEMS[@]} -gt 0 ]; then
  echo "Something went wrong:"
  for problem in "${PROBLEMS[@]}"; do echo "  $problem"; done
  echo
  echo "Run Install.command again, or see INSTALL.txt to install by hand."
  exit 1
fi
echo "PS Record (legacy) $VERSION is installed. Next, in each Photoshop you chose:"
echo "  1. Photoshop > Preferences > Plug-ins: tick Enable Generator (once), then restart Photoshop."
echo "  2. Window > Extensions > PS Record (legacy)."
echo "You can close this window."
exit 0
