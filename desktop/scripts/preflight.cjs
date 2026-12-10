"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const repo = path.resolve(__dirname, "../..");
const platform = `${process.platform}-${process.arch}`;
const vendor = path.join(repo, "desktop", "vendor", platform, "bin");
const suffix = process.platform === "win32" ? ".exe" : "";
const needed = ["python", "postgres", "pg_ctl", "initdb", "createdb", "psql", "redis-server", "rabbitmq-server", "rabbitmqctl", "erl", "epmd", "ffmpeg", "ffprobe", "llama-server"];
const missing = needed.filter(name => !fs.existsSync(path.join(vendor, name + suffix)) &&
  !(process.platform === "win32" && name.startsWith("rabbitmq") && fs.existsSync(path.join(vendor, name + ".bat"))));
if (!fs.existsSync(path.join(vendor, "whisper-cli" + suffix))) missing.push("whisper-cli" + suffix);
if (!fs.existsSync(path.join(repo, "frontend/dist/index.html"))) missing.push("frontend/dist/index.html");
if (missing.length) {
  process.stderr.write(`Cannot build self-contained ${platform} release. Missing bundled components:\n${missing.join("\n")}\nSee desktop/README.md for required runtime layout.\n`);
  process.exitCode = 1;
} else {
  const env = {
    ...process.env,
    PATH: `${vendor}${path.delimiter}${process.env.PATH || ""}`,
    ...(process.platform === "linux" ? {
      LD_LIBRARY_PATH: [path.join(vendor, "../usr/lib/x86_64-linux-gnu"),
        path.join(vendor, "../usr/lib/postgresql/16/lib"), process.env.LD_LIBRARY_PATH].filter(Boolean).join(path.delimiter),
    } : {}),
    PYTHONPATH: [repo, ...["shared", "services/core", "services/video", "services/agent",
      "services/workflow", "services/platform", "services/mcp"].map(x => path.join(repo, x))].join(path.delimiter),
    DATABASE_URL: "postgresql+asyncpg://test:test@127.0.0.1:5432/test",
    REDIS_URL: "redis://127.0.0.1:6379/0",
    RABBITMQ_URL: "amqp://test:test@127.0.0.1:5672//",
    SECRET_KEY: "desktop-package-test-only",
    ADMIN_JWT_SECRET: "desktop-admin-package-test-only",
    WEBSUB_SECRET: "desktop-package-test-websub-secret-1234567890",
    VIRALO_DESKTOP: "1",
  };
  const imports = ["core.main", "video.main", "agent.main", "workflow.main",
    "platform_svc.main", "mcp_svc.server", "workers.celery_app"];
  const python = path.join(vendor, "python" + suffix);
  for (const [name, args] of [["postgres", ["--version"]], ["pg_ctl", ["--version"]],
    ["redis-server", ["--version"]], ["ffmpeg", ["-version"]], ["ffprobe", ["-version"]],
    ["llama-server", ["--help"]], ["whisper-cli", ["--help"]]]) {
    const result = spawnSync(path.join(vendor, name + suffix), args, {
      cwd: repo, env, encoding: "utf8", timeout: 30000, windowsHide: true,
    });
    if (result.error || result.status !== 0) {
      process.stderr.write(`Bundled ${name} failed: ${result.error?.message || result.stderr}\n`);
      process.exitCode = 1;
    }
  }
  for (const name of imports) {
    const result = spawnSync(python, ["-c", `import ${name}`], {
      cwd: repo, env, encoding: "utf8", timeout: 30000, windowsHide: true,
    });
    if (result.error || result.status !== 0) {
      process.stderr.write(`Bundled Python cannot import ${name}:\n${result.error?.message || result.stderr}\n`);
      process.exitCode = 1;
    }
  }
  if (!process.exitCode) {
    process.stdout.write(`Bundled Python and service imports passed for ${platform}. Verify native libraries and end-to-end operations on a clean machine before distributing.\n`);
  }
}
