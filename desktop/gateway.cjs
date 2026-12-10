"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

function targetPort(url, ports) {
  if (url.startsWith("/api/v1/video/") || url === "/api/v1/video" || url.startsWith("/storage/")) return ports.video;
  if (url.startsWith("/api/v1/agent/") || url === "/api/v1/agent" || url.startsWith("/ws/")) return ports.agent;
  if (url.startsWith("/api/v1/platform/") || url === "/api/v1/platform") return ports.platform;
  if (url.startsWith("/api/v1/workflow/") || url === "/api/v1/workflow") return ports.workflow;
  if (url.startsWith("/mcp/") || url.startsWith("/tools/") || url === "/oauth/token") return ports.mcp;
  return ports.core;
}

function createGateway(frontend, ports, { onOAuthCallback, clientEnv = {} } = {}) {
  const root = path.resolve(frontend);
  const server = http.createServer((req, res) => {
    const host = req.headers.host;
    const origin = req.headers.origin;
    const localOrigin = `http://${host}`;
    if (!/^127\.0\.0\.1:\d+$/.test(host || "") || (origin && origin !== localOrigin)) {
      res.writeHead(403); res.end("Local application only"); return;
    }
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/storage/") ||
      url.pathname.startsWith("/mcp/") || url.pathname.startsWith("/tools/") || url.pathname === "/oauth/token") {
      const upstream = http.request({
        hostname: "127.0.0.1", port: targetPort(url.pathname, ports),
        path: req.url, method: req.method,
        headers: { ...req.headers, host: `127.0.0.1:${targetPort(url.pathname, ports)}` },
      }, proxy => {
        res.writeHead(proxy.statusCode, proxy.headers);
        proxy.pipe(res);
      });
      upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end("Local service unavailable"); });
      req.pipe(upstream);
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); res.end(); return; }
    // Integrations sign in through the system browser; its loopback redirect is handed back to the app window.
    if (url.pathname === "/oauth/callback" && !url.searchParams.has("desktop") && onOAuthCallback) {
      url.searchParams.set("desktop", "1");
      if (onOAuthCallback(url.pathname + url.search)) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" });
        res.end('<!doctype html><meta charset="utf-8"><title>Viralo</title><body style="background:#0c0b10;color:#fff;font:16px system-ui,sans-serif;display:grid;place-content:center;min-height:90vh;text-align:center"><h1>Almost done</h1><p>You can close this tab and return to Viralo.</p></body>');
        return;
      }
    }
    let filename;
    try { filename = decodeURIComponent(url.pathname); } catch { res.writeHead(400); res.end(); return; }
    // Deny traversal and avoid serving private runtime files.
    const candidate = path.resolve(root, `.${filename}`);
    if (candidate !== root && !candidate.startsWith(root + path.sep)) { res.writeHead(403); res.end(); return; }
    const file = fs.existsSync(candidate) && fs.statSync(candidate).isFile() ? candidate : path.join(root, "index.html");
    const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".woff2": "font/woff2", ".json": "application/json", ".ico": "image/x-icon" };
    res.writeHead(200, {
      "Content-Type": mime[path.extname(file)] || "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    });
    if (path.basename(file) === "index.html" && Object.keys(clientEnv).length) {
      // Desktop-only settings the prebuilt UI cannot know at build time (public OAuth client ids).
      const config = JSON.stringify(clientEnv).replace(/</g, "\\u003c");
      res.end(fs.readFileSync(file, "utf8").replace("<head>", `<head><script>window.__VIRALO_DESKTOP_ENV__=${config}</script>`));
      return;
    }
    fs.createReadStream(file).pipe(res);
  });
  server.on("upgrade", (req, socket, head) => {
    if (!/^127\.0\.0\.1:\d+$/.test(req.headers.host || "") ||
      (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) ||
      !req.url.startsWith("/ws/")) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return;
    }
    // Agent streaming uses WebSockets; forward the handshake and subsequent bytes.
    const upstream = http.request({
      hostname: "127.0.0.1", port: targetPort(req.url, ports),
      path: req.url, headers: req.headers,
    });
    upstream.on("upgrade", (response, upstreamSocket, upstreamHead) => {
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(response.headers).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
      if (head.length) upstreamSocket.write(head);
      if (upstreamHead.length) socket.write(upstreamHead);
      socket.pipe(upstreamSocket).pipe(socket);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    upstream.end();
  });
  return server;
}

module.exports = { createGateway, targetPort };
