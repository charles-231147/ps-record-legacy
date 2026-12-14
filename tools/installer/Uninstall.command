#!/bin/bash
# Removes PS Record (legacy) from this Mac: the panel, the Generator plugin from every Photoshop
# in /Applications, and the plugin's settings. Recorded timelapses (frames) are kept unless you
# choose to delete them. Double-click it (or right-click > Open the first time), with Photoshop closed.
#
# For tests: PSR_HOME, PSR_APPLICATIONS, PSR_SYSTEM_LIBRARY and PSR_FRAMES_ANSWER (keep/delete)
# point it at fake folders; PSR_TEST_MODE=1 skips the Photoshop check and sudo.

BUNDLE_ID="com.tianyiwang.timelapse.legacy"
PLUGIN_NAME="ps-record-legacy"
USER_HOME="${PSR_HOME:-$HOME}"
APPLICATIONS="${PSR_APPLICATIONS:-/Applications}"
SYSTEM_LIBRARY="${PSR_SYSTEM_LIBRARY:-/Library}"
PROBLEMS=()

remove_path() {
  local target="$1"
  [ -e "$target" ] || [ -L "$target" ] || return 0
  # A symlink is removed by itself; what it points to stays.
  if [ -L "$target" ]; then rm -f "$target"; else rm -rf "$target"; fi 2>/dev/null
  if [ -e "$target" ] || [ -L "$target" ]; then
    if [ "$PSR_TEST_MODE" != "1" ]; then
      echo "  $target needs your Mac password to remove."
      if [ -L "$target" ]; then sudo rm -f "$target"; else sudo rm -rf "$target"; fi
    fi
  fi
  if [ -e "$target" ] || [ -L "$target" ]; then PROBLEMS+=("$target"); else echo "  Removed $target"; fi
}

echo "PS Record (legacy) uninstaller"
echo
if [ "$PSR_TEST_MODE" != "1" ] && pgrep -f "Adobe Photoshop.*/Contents/MacOS/" >/dev/null 2>&1; then
  echo "Photoshop is running. Quit it, then run this again."
  exit 1
fi

echo "Removing the panel and settings..."
remove_path "$USER_HOME/Library/Application Support/Adobe/CEP/extensions/$BUNDLE_ID"
remove_path "$SYSTEM_LIBRARY/Application Support/Adobe/CEP/extensions/$BUNDLE_ID"

DATA_ROOT="$USER_HOME/Library/Application Support/PS Record Legacy"
FRAMES_ROOTS=("$DATA_ROOT")
if [ -f "$DATA_ROOT/settings.json" ]; then
  # The frames folder chosen in the panel, if any. JSON escapes / as \/ only sometimes, so undo it.
  CUSTOM=$(/usr/bin/sed -n 's/.*"storageFolder"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$DATA_ROOT/settings.json" | /usr/bin/sed 's#\\/#/#g')
  [ -n "$CUSTOM" ] && FRAMES_ROOTS+=("$CUSTOM")
fi
FRAMES_FOLDERS=()
for root in "${FRAMES_ROOTS[@]}"; do
  [ -d "$root/sessions" ] && FRAMES_FOLDERS+=("$root/sessions")
done

remove_path "$DATA_ROOT/settings.json"
remove_path "$DATA_ROOT/recording-states.json"
for file in "$DATA_ROOT"/generator-*.json; do [ -e "$file" ] && remove_path "$file"; done

if [ ${#FRAMES_FOLDERS[@]} -gt 0 ]; then
  echo
  echo "Your recorded timelapses are in:"
  for folder in "${FRAMES_FOLDERS[@]}"; do echo "  $folder"; done
  echo "If the regular PS Record saves to the same folder, its timelapses are there too."
  ANSWER="$PSR_FRAMES_ANSWER"
  while [ -z "$ANSWER" ]; do
    read -r -p "Delete them too? This can't be undone. Type yes to delete, or press Return to keep them: " TYPED
    if [ "$TYPED" = "yes" ]; then ANSWER="delete"; elif [ -z "$TYPED" ]; then ANSWER="keep"; fi
  done
  if [ "$ANSWER" = "delete" ]; then
    for folder in "${FRAMES_FOLDERS[@]}"; do
      remove_path "$folder"
      remove_path "$(dirname "$folder")/session-index.json"
    done
  else
    echo "Kept. Reinstalling finds them again; delete the folder yourself when you no longer need it."
  fi
fi
rmdir "$DATA_ROOT" 2>/dev/null && echo "  Removed $DATA_ROOT"

echo
echo "Removing the Generator plugin from Photoshop..."
for photoshop in "$APPLICATIONS"/Adobe\ Photoshop*; do
  [ -d "$photoshop" ] && remove_path "$photoshop/Plug-ins/Generator/$PLUGIN_NAME"
done

echo
if [ ${#PROBLEMS[@]} -gt 0 ]; then
  echo "Done, but these couldn't be removed. Delete them by hand:"
  for problem in "${PROBLEMS[@]}"; do echo "  $problem"; done
  exit 1
fi
echo "PS Record (legacy) is uninstalled. You can close this window."
exit 0
