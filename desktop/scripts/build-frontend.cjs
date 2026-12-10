"use strict";

const { spawnSync } = require("node:child_process");
const path = require("node:path");

// Pin the production UI to the desktop gateway, regardless of local .env files.
const frontend = path.resolve(__dirname, "../../frontend");
const vars = {
  VITE_API_BASE: "/api/v1",
  VITE_VIDEO_BASE: "/api/v1/video",
  VITE_AGENT_BASE: "/api/v1/agent",
  VITE_PLATFORM_BASE: "/api/v1/platform",
  VITE_VEROAGEN_BASE: "/api/v1/veroagen",
};
const result = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "build"], {
  cwd: frontend,
  env: { ...process.env, ...vars },
  stdio: "inherit",
  shell: process.platform === "win32",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
