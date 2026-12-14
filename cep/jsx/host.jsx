// ExtendScript (ES3) helpers the panel calls through evalScript. Each returns a string.

// The Generator plugin's discovery file for this Photoshop: its port and token, or "" if missing.
// Same name the plugin writes: lib/server.js discoveryFile().
function psrDiscovery() {
  var name = "generator-" + String(app.version).replace(/[^0-9A-Za-z.]/g, "_") + ".json";
  var file = new File(Folder.userData.fsName + "/PS Record Legacy/" + name);
  if (!file.exists) return "";
  file.encoding = "UTF-8";
  if (!file.open("r")) return "";
  var text = file.read();
  file.close();
  return text;
}

// Asks where to save the video. Returns the full path, or "" if cancelled.
function psrChooseVideoFile(defaultName) {
  var start = new File(Folder.desktop.fsName + "/" + defaultName);
  var chosen = start.saveDlg("Save the timelapse video", $.os.indexOf("Windows") !== -1 ? "MP4 video:*.mp4" : undefined);
  if (!chosen) return "";
  var path = chosen.fsName;
  if (!/\.mp4$/i.test(path)) path += ".mp4";
  return path;
}

// Asks for a folder. Returns its full path, or "" if cancelled.
function psrChooseFolder(prompt) {
  var folder = Folder.selectDialog(prompt);
  return folder ? folder.fsName : "";
}

// The active document's name without its extension, for the default video name.
function psrActiveDocumentName() {
  try {
    return app.activeDocument.name.replace(/\.[^.]+$/, "");
  } catch (error) {
    return "";
  }
}

// Opens a folder in Explorer or Finder. Returns "" on success, else what went wrong.
function psrOpenFolder(path) {
  try {
    var folder = new Folder(path);
    if (!folder.exists) return "the folder no longer exists";
    return folder.execute() ? "" : "Photoshop couldn't open it";
  } catch (error) {
    return String(error);
  }
}
