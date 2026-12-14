// A small HTTP server on 127.0.0.1 that the panel talks to. Its port and a random token are
// written to a file in the data folder, named after the Photoshop version, so the panel of the
// same Photoshop finds it. Requests without the token are refused, so other local pages can't use it.
"use strict";

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const MAX_BODY_BYTES = 1024 * 1024;

function discoveryFile(dataRoot, photoshopVersion) {
  return path.join(dataRoot, "generator-" + String(photoshopVersion).replace(/[^0-9A-Za-z.]/g, "_") + ".json");
}

// handlers: { name: function (args) -> value or Promise }
function startServer(options) {
  const handlers = options.handlers;
  const token = crypto.randomBytes(16).toString("hex");
  const file = discoveryFile(options.dataRoot, options.photoshopVersion);

  function reply(response, code, body) {
    response.writeHead(code, {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store"
    });
    response.end(JSON.stringify(body));
  }

  const server = http.createServer(function (request, response) {
    if (request.method === "OPTIONS") {
      response.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type" });
      response.end();
      return;
    }
    if (request.method !== "POST" || request.url !== "/rpc") {
      reply(response, 404, { ok: false, error: "not found" });
      return;
    }
    let body = "";
    request.on("data", function (chunk) {
      body += chunk;
      if (body.length > MAX_BODY_BYTES) request.destroy();
    });
    request.on("end", function () {
      let message = null;
      try {
        message = JSON.parse(body);
      } catch (error) {
        reply(response, 400, { ok: false, error: "bad request" });
        return;
      }
      if (!message || message.token !== token) {
        reply(response, 403, { ok: false, error: "wrong token" });
        return;
      }
      const handler = Object.prototype.hasOwnProperty.call(handlers, message.cmd) ? handlers[message.cmd] : null;
      if (!handler) {
        reply(response, 400, { ok: false, error: "unknown command " + message.cmd });
        return;
      }
      Promise.resolve().then(function () { return handler(message.args || {}); }).then(function (value) {
        reply(response, 200, { ok: true, value: value === undefined ? null : value });
      }, function (error) {
        reply(response, 200, { ok: false, error: error && error.message ? error.message : String(error) });
      });
    });
  });

  return new Promise(function (resolve, reject) {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", function () {
      const info = { port: server.address().port, token: token, pid: process.pid, photoshopVersion: options.photoshopVersion, pluginVersion: options.pluginVersion, startedAt: Date.now() };
      fs.writeFileSync(file, JSON.stringify(info), "utf8");
      resolve({
        port: info.port,
        close: function () {
          try {
            fs.unlinkSync(file);
          } catch (error) {
            // Already gone.
          }
          server.close();
        }
      });
    });
  });
}

module.exports = { discoveryFile: discoveryFile, startServer: startServer };
