// Runs inside Photoshop (ExtendScript, ES3). Generator puts `var params = {...};` in front.
// params: { documentId, writeSessionId }  (writeSessionId is "" to only read)
// Returns a JSON string: { name, path, sessionId, written, error }.
// Uses the same XMP namespace and property as the UXP plugin, so either plugin finds the
// other's session.
(function (params) {
  var NS = "http://ns.tianyiwang.com/timelapse/1.0/";
  var PREFIX = "tytimelapse";
  var PROP = "sessionId";
  var out = { name: "", path: "", sessionId: "", written: "", error: "" };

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

  function sessionIdIn(text) {
    var meta = text ? new XMPMeta(text) : new XMPMeta();
    var property = meta.getProperty(NS, PROP);
    return property ? String(property.value) : "";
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
      var to = new ActionDescriptor();
      to.putString(stringIDToTypeID("XMPMetadataAsUTF8"), meta.serialize());
      var set = new ActionDescriptor();
      set.putReference(charIDToTypeID("null"), docRef("XMPMetadataAsUTF8"));
      set.putObject(charIDToTypeID("T   "), charIDToTypeID("Dcmn"), to);
      executeAction(charIDToTypeID("setd"), set, DialogModes.NO);
      out.written = sessionIdIn(readXmp());
    } else if (params.writeSessionId) {
      out.written = out.sessionId;
    }
  } catch (xmpError) {
    out.error = String(xmpError);
  }

  return "{\"name\":" + quote(out.name) + ",\"path\":" + quote(out.path) + ",\"sessionId\":" + quote(out.sessionId)
    + ",\"written\":" + quote(out.written) + ",\"error\":" + quote(out.error) + "}";
})(params);
