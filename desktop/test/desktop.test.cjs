"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { createGateway, targetPort } = require("../gateway.cjs");
const { LocalRuntime, allocatePort, readSecrets, readIntegrationEnv, publicIntegrationIds } = require("../runtime.cjs");

test("RabbitMQ port leaves room for its Erlang distribution listener", async () => {
  for (let i = 0; i < 8; i++) {
    const port = await allocatePort(45000);
    assert.ok(port >= 20000 && port <= 45000);
    assert.ok(port + 20000 <= 65535);
  }
});

test("proxy selects the existing API services and local storage", () => {
  const ports = { core: 1, video: 3, agent: 4, platform: 6, workflow: 7, mcp: 8 };
  assert.equal(targetPort("/api/v1/auth/me", ports), 1);
  assert.equal(targetPort("/api/v1/video/upload", ports), 3);
  assert.equal(targetPort("/api/v1/agent/sessions", ports), 4);
  assert.equal(targetPort("/api/v1/platform/analytics", ports), 6);
  assert.equal(targetPort("/api/v1/workflow/jobs", ports), 7);
  assert.equal(targetPort("/mcp/tools/list", ports), 8);
  assert.equal(targetPort("/oauth/token", ports), 8);
  assert.equal(targetPort("/storage/clips/clip.mp4", ports), 3);
  assert.equal(targetPort("/ws/session", ports), 4);
});

test("desktop credentials are stable across launches and Fernet-compatible", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "viralo-desktop-"));
  try {
    const first = readSecrets(dir);
    assert.deepEqual(readSecrets(dir), first);
    assert.equal(Buffer.from(first.encryptionKey, "base64url").length, 32);
    assert.match(first.postgres, /^[a-f\d]{48}$/);
    assert.match(first.rabbit, /^[a-f\d]{48}$/);
    assert.match(first.websubKey, /^[a-f\d]{64}$/);
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, "secrets.json")).mode & 0o777, 0o600);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("upgrades existing desktop secrets without rotating credentials", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "viralo-desktop-"));
  try {
    const original = readSecrets(dir);
    delete original.websubKey;
    fs.writeFileSync(path.join(dir, "secrets.json"), JSON.stringify(original));
    const upgraded = readSecrets(dir);
    assert.match(upgraded.websubKey, /^[a-f\d]{64}$/);
    for (const [key, value] of Object.entries(original)) assert.equal(upgraded[key], value);
    assert.deepEqual(readSecrets(dir), upgraded);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("integration credentials: only known names are read and only public ids reach the UI", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "viralo-desktop-"));
  try {
    assert.deepEqual(readIntegrationEnv(dir), {});
    fs.writeFileSync(path.join(dir, "integrations.txt"),
      "# note\r\nYOUTUBE_CLIENT_ID = yt-id \nYOUTUBE_CLIENT_SECRET=\"yt-secret\"\nLINKEDIN_CLIENT_ID=\nDATABASE_URL=evil\nPATH=/evil\n");
    const env = readIntegrationEnv(dir);
    assert.deepEqual(env, { YOUTUBE_CLIENT_ID: "yt-id", YOUTUBE_CLIENT_SECRET: "yt-secret" });
    assert.deepEqual(publicIntegrationIds(env), { VITE_YOUTUBE_CLIENT_ID: "yt-id" });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("reports unexpected local service termination", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "viralo-desktop-"));
  try {
    const runtime = new LocalRuntime({ projectRoot: dir, resources: dir, stateDir: dir });
    runtime.ready = true;
    const failed = new Promise(resolve => runtime.once("fatal", resolve));
    runtime.startChild("worker", process.execPath, ["-e", "process.exit(17)"], process.env);
    const error = await failed;
    assert.match(error.message, /worker stopped unexpectedly \(exit 17\)/);
    await runtime.stop();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("desktop shutdown waits for a child process to terminate", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "viralo-desktop-"));
  try {
    const runtime = new LocalRuntime({ projectRoot: dir, resources: dir, stateDir: dir });
    const child = runtime.startChild("worker", process.execPath, ["-e", "setInterval(() => {}, 1000)"], process.env);
    await new Promise(resolve => child.once("spawn", resolve));
    await runtime.stop();
    assert.ok(child.exitCode !== null || child.signalCode !== null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("desktop backend stays pointed at repo modules during development", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "viralo-desktop-"));
  try {
    const runtime = new LocalRuntime({ projectRoot: dir, resources: dir, stateDir: dir });
    const [executable, args] = runtime.python(["-m", "uvicorn", "core.main:app"]);
    assert.equal(executable, "uv");
    assert.deepEqual(args.slice(-3), ["-m", "uvicorn", "core.main:app"]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("gateway serves the React bundle and forwards API calls without changing URLs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "viralo-desktop-"));
  fs.writeFileSync(path.join(dir, "index.html"), "<head></head><h1>Viralo</h1>");
  const upstream = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ method: req.method, url: req.url }));
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const port = upstream.address().port;
  const handed = { accept: false, urls: [] };
  const gateway = createGateway(dir, { core: port, video: port, agent: port, platform: port, workflow: port, mcp: port },
    { onOAuthCallback: target => { handed.urls.push(target); return handed.accept; }, clientEnv: { VITE_YOUTUBE_CLIENT_ID: "a</script>" } });
  await new Promise(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${gateway.address().port}`;
  try {
    const html = await fetch(`${base}/projects/anything`);
    assert.equal(html.status, 200);
    assert.match(await html.text(), /^<head><script>window\.__VIRALO_DESKTOP_ENV__=\{"VITE_YOUTUBE_CLIENT_ID":"a\\u003c\/script>"\}<\/script><\/head><h1>Viralo/);
    const api = await fetch(`${base}/api/v1/video/videos?limit=2`, { method: "POST" });
    assert.deepEqual(await api.json(), { method: "POST", url: "/api/v1/video/videos?limit=2" });
    const stored = await fetch(`${base}/storage/clips/demo.mp4?sig=x`);
    assert.deepEqual(await stored.json(), { method: "GET", url: "/storage/clips/demo.mp4?sig=x" });
    const mcp = await fetch(`${base}/mcp/tools/list`);
    assert.deepEqual(await mcp.json(), { method: "GET", url: "/mcp/tools/list" });
    assert.equal((await fetch(`${base}/hello`, { method: "DELETE" })).status, 405);
    // No sign-in pending: the callback is just the app. Pending: it is handed to the window once.
    assert.match(await (await fetch(`${base}/oauth/callback?code=c&state=s`)).text(), /<h1>Viralo/);
    handed.accept = true;
    assert.match(await (await fetch(`${base}/oauth/callback?code=c&state=s`)).text(), /return to Viralo/);
    assert.deepEqual(handed.urls, ["/oauth/callback?code=c&state=s&desktop=1", "/oauth/callback?code=c&state=s&desktop=1"]);
    assert.match(await (await fetch(`${base}${handed.urls[0]}`)).text(), /<h1>Viralo/);
    const badHost = await new Promise((resolve, reject) => {
      http.get({ hostname: "127.0.0.1", port: gateway.address().port, headers: { host: "evil.example:1234" } },
        response => { response.resume(); resolve(response.statusCode); }).on("error", reject);
    });
    assert.equal(badHost, 403);
    assert.equal((await fetch(base, { headers: { Origin: "https://evil.example" } })).status, 403);
  } finally {
    await new Promise(resolve => gateway.close(resolve));
    await new Promise(resolve => upstream.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
