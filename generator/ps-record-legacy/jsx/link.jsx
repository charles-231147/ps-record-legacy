// Runs inside Photoshop (ExtendScript, ES3). Generator puts `var params = {...};` in front.
// params: { documentId, writeSessionId, writePaintedMs, writePaintedEstimated }
// (writeSessionId and writePaintedMs are "" to only read)
// Returns a JSON string: { name, path, sessionId, written, paintedMs, paintedEstimated,
// paintWritten, error }. All values are strings.
// Uses the same XMP namespace and properties as the UXP plugin, so either plugin finds the
// other's session and painting time.
(function (params) {
  var NS = "http://ns.tianyiwang.com/timelapse/1.0/";
  var PREFIX = "tytimelapse";
  var PROP = "sessionId";
  var out = { name: "", path: "", sessionId: "", written: "", paintedMs: "", paintedEstimated: "", paintWritten: "", error: "" };

  function quote(text) {
    return "\"" + String(text)
      .replace(/\\/g, "\\\\")
      .replace(/"/g, "\\\"")
      .replace(/\r/g, "\\r")
      .replace(/\n/g, "\\n")
      .replace(/\t/g, "\\t") + "\"";
  }

  function docRef(property) {
    var ref = new ActionReference();
    if (property) ref.putProperty(charIDToTypeID("Prpr"), stringIDToTypeID(property));
    ref.putIdentifier(charIDToTypeID("Dcmn"), params.documentId);
    return ref;
  }

  function readXmp() {
    var key = stringIDToTypeID("XMPMetadataAsUTF8");
    var desc = executeActionGet(docRef("XMPMetadataAsUTF8"));
    return desc.hasKey(key) ? desc.getString(key) : "";
  }

  function valueIn(text, name) {
    var meta = text ? new XMPMeta(text) : new XMPMeta();
    var property = meta.getProperty(NS, name);
    return property ? String(property.value) : "";
  }

  function sessionIdIn(text) {
    return valueIn(text, PROP);
  }

  function writeMeta(meta) {
    var to = new ActionDescriptor();
    to.putString(stringIDToTypeID("XMPMetadataAsUTF8"), meta.serialize());
    var set = new ActionDescriptor();
    set.putReference(charIDToTypeID("null"), docRef("XMPMetadataAsUTF8"));
    set.putObject(charIDToTypeID("T   "), charIDToTypeID("Dcmn"), to);
    executeAction(charIDToTypeID("setd"), set, DialogModes.NO);
  }

  // In front, with unsaved changes already.
  function canWritePaintTime() {
    return app.documents.length > 0 && app.activeDocument.id === params.documentId && !app.activeDocument.saved;
  }

  try {
    var titleKey = stringIDToTypeID("title");
    var titleDesc = executeActionGet(docRef("title"));
    if (titleDesc.hasKey(titleKey)) out.name = titleDesc.getString(titleKey);
  } catch (titleError) {
    // Left empty.
  }

  try {
    var fileKey = stringIDToTypeID("fileReference");
    var fileDesc = executeActionGet(docRef("fileReference"));
    if (fileDesc.hasKey(fileKey)) out.path = fileDesc.getPath(fileKey).fsName;
  } catch (fileError) {
    // An unsaved document has no file.
  }

  try {
    if (!ExternalObject.AdobeXMPScript) ExternalObject.AdobeXMPScript = new ExternalObject("lib:AdobeXMPScript");
    XMPMeta.registerNamespace(NS, PREFIX);
    var text = readXmp();
    out.sessionId = sessionIdIn(text);

    if (params.writeSessionId && out.sessionId !== params.writeSessionId) {
      var meta = text ? new XMPMeta(text) : new XMPMeta();
      meta.setProperty(NS, PROP, params.writeSessionId);
      writeMeta(meta);
      out.written = sessionIdIn(readXmp());
    } else if (params.writeSessionId) {
      out.written = out.sessionId;
    }

    out.paintedMs = valueIn(text, "paintedMs");
    out.paintedEstimated = valueIn(text, "paintedEstimated");
    if (params.writePaintedMs && canWritePaintTime()) {
      var paintMeta = text ? new XMPMeta(text) : new XMPMeta();
      paintMeta.setProperty(NS, "paintedMs", params.writePaintedMs);
      if (params.writePaintedEstimated) paintMeta.setProperty(NS, "paintedEstimated", "true");
      writeMeta(paintMeta);
      out.paintWritten = "true";
    }
  } catch (xmpError) {
    out.error = String(xmpError);
  }

  return "{\"name\":" + quote(out.name) + ",\"path\":" + quote(out.path) + ",\"sessionId\":" + quote(out.sessionId)
    + ",\"written\":" + quote(out.written) + ",\"paintedMs\":" + quote(out.paintedMs)
    + ",\"paintedEstimated\":" + quote(out.paintedEstimated) + ",\"paintWritten\":" + quote(out.paintWritten) + ",\"error\":" + quote(out.error) + "}";
})(params);
