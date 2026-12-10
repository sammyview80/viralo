"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { EventEmitter } = require("node:events");

const SERVICES = [
  ["core", "core.main:app", "core"],
  ["video", "video.main:app", "video"],
  ["agent", "agent.main:app", "agent"],
  ["workflow", "workflow.main:app", "workflow"],
  ["platform", "platform_svc.main:app", "platform"],
  ["mcp", "mcp_svc.server:app", "mcp"],
];
const QUEUES = [
  "viralo.video.pipeline", "viralo.video.ai", "viralo.video.upload", "viralo.video.generate",
  "viralo.agent.run", "viralo.workflow.execute", "viralo.post.publish", "viralo.analytics.ingest",
  "viralo.notifications", "viralo.post.schedule", "viralo.webhooks",
].join(",");
const LONG_RUNNING = new Set(["redis", "epmd", "rabbitmq", "llama", "worker", "beat", ...SERVICES.map(([name]) => name)]);

// The user's own OAuth app credentials. Only these names are read, so the file cannot override runtime settings.
const INTEGRATION_KEY = /^(YOUTUBE|INSTAGRAM|TIKTOK|TWITTER|LINKEDIN|FACEBOOK)_[A-Z0-9_]+$/;
const INTEGRATION_TEMPLATE = `# Viralo Desktop: credentials of your own OAuth apps, one NAME=value per line.
# Register this redirect URL with each provider: http://127.0.0.1:34180/oauth/callback
# Leave a platform blank to keep it disabled. Restart Viralo after saving.

YOUTUBE_CLIENT_ID=
YOUTUBE_CLIENT_SECRET=
LINKEDIN_CLIENT_ID=
LINKEDIN_CLIENT_SECRET=
TWITTER_API_KEY=
TWITTER_API_SECRET=
FACEBOOK_APP_ID=
FACEBOOK_APP_SECRET=
INSTAGRAM_CLIENT_ID=
INSTAGRAM_CLIENT_SECRET=
TIKTOK_CLIENT_KEY=
TIKTOK_CLIENT_SECRET=
`;
// Public client identifiers the UI needs to start a sign-in. Secrets never leave the backend.
const PUBLIC_IDS = {
  YOUTUBE_CLIENT_ID: "VITE_YOUTUBE_CLIENT_ID", LINKEDIN_CLIENT_ID: "VITE_LI_CLIENT_ID", TWITTER_API_KEY: "VITE_TWITTER_KEY",
  FACEBOOK_APP_ID: "VITE_FB_APP_ID", INSTAGRAM_CLIENT_ID: "VITE_IG_CLIENT_ID", TIKTOK_CLIENT_KEY: "VITE_TIKTOK_KEY",
};

function readIntegrationEnv(stateDir) {
  let text;
  try { text = fs.readFileSync(path.join(stateDir, "integrations.txt"), "utf8"); } catch { return {}; }
  const found = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    const value = match && match[2].replace(/^(["'])(.*)\1$/, "$2");
    if (value && INTEGRATION_KEY.test(match[1])) found[match[1]] = value;
  }
  return found;
}

function publicIntegrationIds(env) {
  return Object.fromEntries(Object.entries(PUBLIC_IDS).filter(([name]) => env[name]).map(([name, client]) => [client, env[name]]));
}

async function allocatePort(maxPort = 65535) {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      return await new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once("error", reject);
        const requested = maxPort === 65535 ? 0 : crypto.randomInt(20000, maxPort + 1);
        server.listen(requested, "127.0.0.1", () => {
          const port = server.address().port;
          server.close(() => resolve(port));
        });
      });
    } catch (error) {
      if (error.code !== "EADDRINUSE") throw error;
    }
  }
  throw new Error("No available port found for the local service");
}

function waitForPort(port, processAlive, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      if (!processAlive()) return reject(new Error(`Process exited before port ${port} opened`));
      const sock = net.connect({ host: "127.0.0.1", port });
      sock.once("connect", () => { sock.destroy(); resolve(); });
      sock.once("error", () => {
        sock.destroy();
        if (Date.now() >= deadline) reject(new Error(`Local service on port ${port} did not start`));
        else setTimeout(check, 250);
      });
    };
    check();
  });
}

function waitForHealth(port, processAlive, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      if (!processAlive()) return reject(new Error(`Service on ${port} stopped during startup`));
      http.get(`http://127.0.0.1:${port}/health`, res => {
        res.resume();
        if (res.statusCode === 200) return resolve();
        retry();
      }).on("error", retry);
    };
    const retry = () => Date.now() >= deadline
      ? reject(new Error(`Service on ${port} failed its health check`))
      : setTimeout(check, 350);
    check();
  });
}

function readSecrets(stateDir) {
  const file = path.join(stateDir, "secrets.json");
  if (fs.existsSync(file)) {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!saved.postgres || !saved.redis || !saved.rabbit || !saved.secretKey || !saved.encryptionKey || !saved.adminKey) {
      throw new Error(`Incomplete desktop secrets: ${file}`);
    }
    if (!saved.mcpKey || !saved.websubKey) {
      saved.mcpKey ||= crypto.randomBytes(32).toString("hex");
      saved.websubKey ||= crypto.randomBytes(32).toString("hex");
      fs.writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
    }
    return saved;
  }
  const secrets = {
    postgres: crypto.randomBytes(24).toString("hex"),
    redis: crypto.randomBytes(24).toString("hex"),
    rabbit: crypto.randomBytes(24).toString("hex"),
    secretKey: crypto.randomBytes(32).toString("hex"),
    adminKey: crypto.randomBytes(32).toString("hex"),
    mcpKey: crypto.randomBytes(32).toString("hex"),
    websubKey: crypto.randomBytes(32).toString("hex"),
    encryptionKey: crypto.randomBytes(32).toString("base64url") + "=",
  };
  fs.writeFileSync(file, JSON.stringify(secrets), { mode: 0o600, flag: "wx" });
  return secrets;
}

class LocalRuntime extends EventEmitter {
  constructor({ projectRoot, resources, stateDir, packaged = false, modelPath = "", whisperPath = "" }) {
    super();
    this.projectRoot = projectRoot;
    this.resources = resources;
    this.stateDir = stateDir;
    this.packaged = packaged;
    this.modelPath = modelPath;
    this.whisperPath = whisperPath;
    // Installed builds ship their native runtime; a source checkout uses desktop/vendor when it has been staged.
    this.runtimeRoot = path.join(packaged ? path.join(resources, "runtime") : path.join(__dirname, "vendor"), `${process.platform}-${process.arch}`);
    this.bundled = packaged || fs.existsSync(path.join(this.runtimeRoot, "bin"));
    this.children = [];
    this.stopping = false;
    this.pgStarted = false;
    this.ready = false;
  }

  binary(name) {
    if (!this.bundled) return name;
    const platformDir = this.runtimeRoot;
    const binName = process.platform === "win32" ? `${name}.exe` : name;
    const filename = path.join(platformDir, "bin", binName);
    if (process.platform === "win32" && name.startsWith("rabbitmq")) {
      const bat = path.join(platformDir, "bin", `${name}.bat`);
      if (fs.existsSync(bat)) return bat;
    }
    if (!fs.existsSync(filename)) throw new Error(`Missing bundled executable ${filename}. Desktop release is incomplete.`);
    return filename;
  }

  startChild(label, executable, args, env = this.env) {
    const logDir = path.join(this.stateDir, "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const output = fs.openSync(path.join(logDir, `${label}.log`), "a");
    const child = spawn(executable, args, {
      cwd: this.projectRoot,
      env,
      stdio: ["ignore", output, output],
      windowsHide: true,
      shell: process.platform === "win32" && executable.endsWith(".bat"),
    });
    fs.closeSync(output);
    child.label = label;
    child.on("error", error => {
      child.startupError = error;
      if (this.ready && !this.stopping && LONG_RUNNING.has(label)) {
        this.emit("fatal", new Error(`${label} failed: ${error.message}`));
      }
    });
    child.on("exit", (code, signal) => {
      if (this.ready && !this.stopping && LONG_RUNNING.has(label) && !child.startupError) {
        this.emit("fatal", new Error(`${label} stopped unexpectedly (${signal || `exit ${code}`}); see ${path.join(logDir, `${label}.log`)}`));
      }
    });
    this.children.push(child);
    return child;
  }

  async runCommand(label, executable, args, env = this.env) {
    const child = this.startChild(label, executable, args, env);
    const exit = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", code => resolve(code));
    });
    if (exit !== 0) throw new Error(`${label} failed (exit ${exit}); see ${path.join(this.stateDir, "logs", `${label}.log`)}`);
  }

  python(args) {
    if (this.packaged) return [this.binary("python"), args];
    const venv = path.join(this.projectRoot, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
    if (fs.existsSync(venv)) return [venv, args];
    // Development can use uv's already-installed workspace environment.
    return ["uv", ["run", "--no-sync", "--all-packages", "python", ...args]];
  }

  startPython(label, args) {
    const [binary, argv] = this.python(args);
    return this.startChild(label, binary, argv);
  }

  async start(frontendPort) {
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const secrets = readSecrets(this.stateDir);
    const ports = {};
    for (const name of ["postgres", "redis", "epmd", "rabbit", "core", "video", "agent", "workflow", "platform", "mcp", "llm"]) {
      // RabbitMQ also opens an Erlang distribution listener at AMQP port + 20000.
      ports[name] = await allocatePort(name === "rabbit" ? 45000 : 65535);
    }
    this.ports = ports;
    const localRoot = this.projectRoot;
    const runtimeRoot = this.runtimeRoot;
    const binDirs = [this.bundled && path.join(runtimeRoot, "bin"),
      !this.packaged && path.join(this.projectRoot, ".venv", process.platform === "win32" ? "Scripts" : "bin")].filter(Boolean);
    const pythonPaths = [localRoot, "shared", "services/core", "services/video", "services/agent", "services/workflow", "services/platform", "services/mcp"]
      .map((p, i) => i === 0 ? p : path.join(localRoot, p)).join(path.delimiter);
    this.env = {
      ...process.env,
      PYTHONPATH: pythonPaths,
      ...readIntegrationEnv(this.stateDir),
      PATH: [...binDirs, process.env.PATH || ""].join(path.delimiter),
      ...(this.bundled && process.platform === "linux" ? {
        LD_LIBRARY_PATH: [path.join(runtimeRoot, `usr/lib/${process.arch === "arm64" ? "aarch64" : "x86_64"}-linux-gnu`),
          path.join(runtimeRoot, "usr/lib/postgresql/16/lib"), process.env.LD_LIBRARY_PATH].filter(Boolean).join(path.delimiter),
      } : {}),
      DATABASE_URL: `postgresql+asyncpg://viralo:${secrets.postgres}@127.0.0.1:${ports.postgres}/viralo`,
      REDIS_URL: `redis://:${secrets.redis}@127.0.0.1:${ports.redis}/0`,
      RABBITMQ_URL: `amqp://viralo:${secrets.rabbit}@127.0.0.1:${ports.rabbit}//`,
      CELERY_BROKER_URL: `amqp://viralo:${secrets.rabbit}@127.0.0.1:${ports.rabbit}//`,
      SECRET_KEY: secrets.secretKey,
      ADMIN_JWT_SECRET: secrets.adminKey,
      VIRALO_API_KEY: secrets.mcpKey,
      WEBSUB_SECRET: secrets.websubKey,
      PUBLIC_BASE_URL: `http://127.0.0.1:${frontendPort}`,
      ENCRYPTION_KEY: secrets.encryptionKey,
      SELF_HOSTED: "true",
      ENVIRONMENT: "development",
      DEBUG: "false",
      APP_DOMAIN: "127.0.0.1",
      FRONTEND_URL: `http://127.0.0.1:${frontendPort}`,
      CORS_ALLOWED_ORIGINS: `http://127.0.0.1:${frontendPort}`,
      STORAGE_PROVIDER: "local",
      LOCAL_STORAGE_DIR: path.join(this.stateDir, "storage"),
      VIDEO_TEMP_DIR: path.join(this.stateDir, "video-tmp"),
      TREND_CACHE_DIR: path.join(this.stateDir, "trend-cache"),
      YT_COOKIES_LIVE: path.join(this.stateDir, "yt", "cookies.txt"),
      YTDLP_DISABLE_POT: "1",
      TMPDIR: path.join(this.stateDir, "tmp"),
      TEMP: path.join(this.stateDir, "tmp"),
      TMP: path.join(this.stateDir, "tmp"),
      VIDEO_SVC_BASE: `http://127.0.0.1:${ports.video}/api/v1/video`,
      CORE_SVC_BASE: `http://127.0.0.1:${ports.core}/api/v1`,
      PLATFORM_SVC_BASE: `http://127.0.0.1:${ports.platform}/api/v1/platform`,
      VIRALO_DESKTOP: "1",
      ...Object.fromEntries(SERVICES.map(([name]) => [`VIRALO_${name.toUpperCase()}_PORT`, String(ports[name])])),
    };
    for (const dir of ["storage", "video-tmp", "trend-cache", "yt", "tmp"]) {
      fs.mkdirSync(path.join(this.stateDir, dir), { recursive: true });
    }
    if (this.whisperPath) {
      if (!fs.existsSync(this.whisperPath)) throw new Error(`Local speech model not found: ${this.whisperPath}`);
      this.env.VIRALO_WHISPER_MODEL = this.whisperPath;
      this.env.VIRALO_WHISPER_CLI = this.binary("whisper-cli");
    }

    try {
      this.emit("status", "Starting database…");
      await this.startPostgres(secrets.postgres);
      // Keep the Redis password out of the process command line.
      const redisConfig = path.join(this.stateDir, "redis.conf");
      fs.writeFileSync(redisConfig, [
        "bind 127.0.0.1", `port ${ports.redis}`, "protected-mode yes",
        `requirepass ${secrets.redis}`, `dir ${JSON.stringify(this.stateDir)}`, "appendonly yes", "",
      ].join("\n"), { mode: 0o600 });
      const redis = this.startChild("redis", this.binary("redis-server"), [redisConfig]);
      await waitForPort(ports.redis, () => redis.exitCode === null && !redis.startupError);
      this.emit("status", "Starting task queue…");
      await this.startRabbit(secrets.rabbit);

      if (this.modelPath) {
        this.emit("status", "Loading local AI model…");
        if (!fs.existsSync(this.modelPath)) throw new Error(`Local model not found: ${this.modelPath}`);
        const model = this.startChild("llama", this.binary("llama-server"), [
          "--model", this.modelPath, "--alias", "viralo-local", "--host", "127.0.0.1", "--port", String(ports.llm),
        ]);
        // llama.cpp opens its socket before the model has finished loading.
        await waitForHealth(ports.llm, () => model.exitCode === null && !model.startupError, 300000);
        this.env.VIRALO_LOCAL_MODEL = "viralo-local";
        this.env.VIRALO_LOCAL_LLM_URL = `http://127.0.0.1:${ports.llm}/v1`;
      }

      for (const [name, app] of SERVICES) {
        this.emit("status", `Starting ${name} service…`);
        const child = this.startPython(name, ["-m", "uvicorn", app, "--host", "127.0.0.1", "--port", String(ports[name])]);
        await waitForHealth(ports[name], () => child.exitCode === null && !child.startupError, name === "core" ? 180000 : 60000);
      }
      const worker = this.startPython("worker", ["-m", "celery", "-A", "workers.celery_app", "worker", "--pool=solo", "--concurrency=1", "-Q", QUEUES, "--loglevel=info"]);
      const beat = this.startPython("beat", ["-m", "celery", "-A", "workers.celery_app", "beat", "--schedule", path.join(this.stateDir, "celerybeat-schedule"), "--loglevel=info"]);
      await new Promise(resolve => setTimeout(resolve, 1500));
      for (const [label, child] of [["worker", worker], ["beat", beat]]) {
        if (child.exitCode !== null || child.signalCode !== null || child.startupError) {
          throw new Error(`${label} exited during startup; see ${path.join(this.stateDir, "logs", `${label}.log`)}`);
        }
      }
      this.ready = true;
      return ports;
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async startPostgres(password) {
    const pgDir = path.join(this.stateDir, "postgres");
    const postgresEnv = { ...this.env, PGPASSWORD: password, PGHOST: "127.0.0.1", PGPORT: String(this.ports.postgres), PGUSER: "viralo" };
    if (!fs.existsSync(path.join(pgDir, "PG_VERSION"))) {
      const passwordFile = path.join(this.stateDir, `pg-password-${crypto.randomBytes(8).toString("hex")}.tmp`);
      fs.writeFileSync(passwordFile, `${password}\n`, { mode: 0o600, flag: "wx" });
      try {
        await this.runCommand("initdb", this.binary("initdb"), ["-D", pgDir, "-U", "viralo", "--pwfile", passwordFile, "--auth-host=scram-sha-256", "--auth-local=scram-sha-256"], postgresEnv);
      } finally { fs.rmSync(passwordFile, { force: true }); }
    }
    if (fs.existsSync(path.join(pgDir, "postmaster.pid"))) {
      // Recover a PostgreSQL process left behind by an unclean application exit.
      const old = this.startChild("pg-recover", this.binary("pg_ctl"), ["-D", pgDir, "-m", "fast", "-w", "stop"], postgresEnv);
      await new Promise(resolve => { old.once("error", resolve); old.once("exit", resolve); });
    }
    await this.runCommand("pg-start", this.binary("pg_ctl"), [
      "-D", pgDir, "-l", path.join(this.stateDir, "logs", "postgres.log"),
      // Do not require the machine's system PostgreSQL socket directory.
      "-o", `-h 127.0.0.1 -p ${this.ports.postgres} -c unix_socket_directories=`, "-w", "start",
    ], postgresEnv);
    this.pgStarted = true;
    // Fresh clusters have only postgres/template databases; create the app database once.
    const createdb = this.startChild("createdb", this.binary("createdb"), ["-h", "127.0.0.1", "-p", String(this.ports.postgres), "-U", "viralo", "viralo"], postgresEnv);
    const exit = await new Promise((resolve, reject) => { createdb.once("error", reject); createdb.once("exit", resolve); });
    if (exit !== 0) {
      // createdb reports an error when the database already exists; verify it is usable.
      await this.runCommand("pg-check", this.binary("psql"), ["-h", "127.0.0.1", "-p", String(this.ports.postgres), "-U", "viralo", "-d", "viralo", "-c", "SELECT 1"], postgresEnv);
    }
  }

  async startRabbit(password) {
    const conf = path.join(this.stateDir, "rabbitmq.conf");
    fs.writeFileSync(conf, `listeners.tcp.1 = 127.0.0.1:${this.ports.rabbit}\ndefault_user = viralo\ndefault_pass = ${password}\nloopback_users.viralo = true\n`, { mode: 0o600 });
    const env = {
      ...this.env,
      // A private epmd: never depend on (or collide with) a system-wide Erlang port mapper.
      ERL_EPMD_PORT: String(this.ports.epmd),
      ERL_CRASH_DUMP: path.join(this.stateDir, "logs", "erl_crash.dump"),
      RABBITMQ_CONFIG_FILE: conf.slice(0, -".conf".length),
      RABBITMQ_MNESIA_BASE: path.join(this.stateDir, "rabbitmq"),
      RABBITMQ_LOG_BASE: path.join(this.stateDir, "logs"),
      RABBITMQ_NODENAME: "viralo@localhost",
      RABBITMQ_NODE_PORT: String(this.ports.rabbit),
      RABBITMQ_NODE_IP_ADDRESS: "127.0.0.1",
      ERL_EPMD_ADDRESS: "127.0.0.1",
      RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS: "-kernel inet_dist_use_interface {127,0,0,1}",
      HOME: this.stateDir,
    };
    this.rabbitEnv = env;
    const epmd = this.epmdChild = this.startChild("epmd", this.binary("epmd"), [], env);
    await waitForPort(this.ports.epmd, () => epmd.exitCode === null && !epmd.startupError);
    const rabbit = this.startChild("rabbitmq", this.binary("rabbitmq-server"), [], env);
    this.rabbitChild = rabbit;
    await waitForPort(this.ports.rabbit, () => rabbit.exitCode === null && !rabbit.startupError, 120000);
  }

  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    this.ready = false;
    const terminate = async child => {
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
      const exited = new Promise(resolve => { child.once("exit", resolve); child.once("error", resolve); });
      try { child.kill("SIGTERM"); } catch { return; }
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 5000))]);
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill("SIGKILL"); } catch { /* already exited */ }
        await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 1000))]);
      }
    };
    // Services and workers drain while Redis and RabbitMQ are still up; the stores go down after them.
    const stores = new Set(["redis", "rabbitmq", "epmd"]);
    await Promise.all(this.children.filter(child => !stores.has(child.label)).map(terminate));
    await Promise.all(this.children.filter(child => child.label === "redis").map(terminate));
    if (this.rabbitEnv) {
      try {
        const shutdown = spawn(this.binary("rabbitmqctl"), ["-n", "viralo@localhost", "shutdown"], {
          env: this.rabbitEnv, cwd: this.projectRoot, stdio: "ignore", windowsHide: true,
          shell: process.platform === "win32" && this.binary("rabbitmqctl").endsWith(".bat"),
        });
        await Promise.race([
          new Promise(resolve => { shutdown.once("exit", resolve); shutdown.once("error", resolve); }),
          new Promise(resolve => setTimeout(() => { shutdown.kill(); resolve(); }, 8000)),
        ]);
      } catch { /* fall through to child termination */ }
      this.rabbitEnv = null;
    }
    if (this.rabbitChild && this.rabbitChild.exitCode === null && this.rabbitChild.signalCode === null) {
      try { this.rabbitChild.kill("SIGTERM"); } catch { /* process already gone */ }
    }
    // rabbitmqctl needs epmd to find the node, so it goes last.
    if (this.epmdChild && this.epmdChild.exitCode === null) {
      try { this.epmdChild.kill("SIGTERM"); } catch { /* process already gone */ }
    }
    if (this.pgStarted) {
      const [bin] = [this.binary("pg_ctl")];
      await new Promise(resolve => {
        const child = spawn(bin, ["-D", path.join(this.stateDir, "postgres"), "-m", "fast", "-w", "stop"], { env: this.env, stdio: "ignore", windowsHide: true });
        child.once("error", resolve);
        child.once("exit", resolve);
      });
      this.pgStarted = false;
    }
  }
}

module.exports = { LocalRuntime, INTEGRATION_TEMPLATE, publicIntegrationIds, readIntegrationEnv, allocatePort, readSecrets, waitForPort, waitForHealth };
