# Viralo Desktop

The `desktop/` application runs Viralo's **existing React UI** in an Electron window. A native process supervisor starts the six existing FastAPI services (core, video, agent, workflow, platform, MCP), PostgreSQL, Redis, RabbitMQ, and a single Celery worker and scheduler. The UI talks to these services through a gateway bound to `127.0.0.1:34180`, so its existing API paths, cookies and uploads work without a Docker network or a reverse proxy.

User data, the local database, generated secrets, model selection, video files, task queues, and logs are stored in Electron's **userData/local** directory. Nothing is deleted on ordinary app exit. Only one copy of the app may run at a time. Backend processes bind to loopback; desktop AI mode uses the user's local GGUF model and does not fall back to cloud LLMs.

The supervisor also creates a persistent WebSub signing secret (required for the platform service to boot), keeps Redis credentials in a private configuration file, and reports unexpected service exits. Desktop WebSub callbacks are local-only: remote YouTube push subscriptions cannot reach a private desktop without a publicly reachable callback.

## Run from source (Docker-free development)

On the developer's computer, install **Python 3.12**, [uv](https://docs.astral.sh/uv/), **Node.js**, PostgreSQL 16 (`postgres`, `pg_ctl`, `initdb`, `createdb`, `psql`), **Redis**, **RabbitMQ + Erlang**, **FFmpeg**, and optionally `llama-server` from llama.cpp for GGUF chat models and `whisper-cli` from whisper.cpp for local transcription. All commands must be on `PATH`, unless `desktop/vendor/<platform>-<arch>/bin` has been staged (see *Building other platforms*): a source checkout then uses those binaries automatically. PostgreSQL's tools must be usable by an unprivileged account. The native binaries replace the Docker services; do not run Docker alongside this instance. You also need the system libraries used by Python wheels (PyAV, OpenCV, etc.).

```bash
# From repository root (requires network the first time to install development dependencies)
uv sync --python 3.12 --all-packages --no-dev
cd frontend && npm ci && cd ..
cd desktop && npm ci && npm run build:frontend && npm start
```

At first launch, choose a **GGUF chat model** file (optional). With a model selected, the supervisor starts the local `llama-server` inference process and routes the application's JSON and agent LLM calls to it. **File → Change Local AI Model…** allows switching the file with an app restart. If no model is chosen, AI features needing a chat model will fail with an explanatory message; the app will not silently switch to a paid API.

For offline speech-to-text and captions, choose **File → Change Local Speech Model…** and select a multilingual **whisper.cpp `ggml-*.bin`** model. The app transcribes the video locally with FFmpeg and `whisper-cli`. Chat GGUF and Whisper speech models are different; both must be provided for an offline AI clip pipeline. Without a speech model, transcription is skipped. In desktop mode Groq transcription is never used. Word timings are estimated from subtitle cues and can be less accurate than cloud word-level timestamps. Whisper model files are user supplied; they are not bundled yet.

Instead of a GGUF model, developers may supply `VIRALO_LOCAL_MODEL` and `VIRALO_LOCAL_LLM_URL` pointing to a separately running OpenAI-compatible local inference server (such as Ollama `/v1`). These settings are inherited by child processes. A model selected through the dialog takes precedence.

Logs are under `userData/local/logs` (on Linux typically `~/.config/viralo-desktop/local/logs`). The desktop app starts the services when opened and stops them when closed. Only run one Viralo Desktop process at a time; the UI gateway uses port 34180 for stable sign-in cookies.

## Connecting social accounts

The desktop build ships **no OAuth app credentials**; you connect platforms with your own OAuth apps:

1. Choose **File → Integration Credentials…**. It opens `userData/local/integrations.txt` (created from a template, readable only by you) in your text editor.
2. Fill in the client id and secret of each platform you want, and register `http://127.0.0.1:34180/oauth/callback` as the redirect URL in that provider's developer console.
3. Restart Viralo, then press **Connect** on the Integrations page.

**Connect** opens the provider's sign-in in the system browser; the provider redirects to the loopback URL and the gateway hands that back to the app window. Only the listed platform names are read from the file, secrets stay in the local backend, and only the public client ids are given to the UI. Providers that accept only `https` redirect URLs cannot be connected from a desktop install.

## Linux installer (Ubuntu/Debian x64)

The Linux release is a single `.deb` installer containing Electron, the React UI, Python services, PostgreSQL, Redis, RabbitMQ, FFmpeg, llama.cpp, and whisper.cpp. The destination computer does **not** need Docker, Node, Python, or a separate database server. Copy `desktop/dist/viralo-desktop_0.1.0_amd64.deb` to the destination computer, open it in the package installer, or install it using:

```bash
sudo apt install ./viralo-desktop_0.1.0_amd64.deb
```

Open **Viralo** from the application menu. The app stores user data under the current user's application data directory; installing an update does not normally remove that data. The installation expands to roughly 1.6 GB before user data and AI models. You must provide your own compatible GGUF chat model and, for transcription, a separate whisper.cpp model file through the app's menus.

This build has been packaged and its native services, login, and GUI startup exercised on the Linux build computer. Installation and the video/AI pipeline have **not** yet been validated on a clean second computer. Treat it as a release candidate until those checks pass.

The earlier AppImage build is not a supported Linux release on modern Ubuntu: AppArmor restricts Chromium's unprivileged user namespaces, and an AppImage cannot supply the required root-owned setuid sandbox helper. The Debian package preserves that helper's permissions when installed by the system package manager. Avoid running the application with `--no-sandbox` in normal use.

## Building other platforms

`npm run package` builds the frontend with local API paths and uses electron-builder to produce a platform-specific **Debian installer (Linux), DMG (macOS), or installer EXE (Windows)**, with the frontend and Python source included. Packaging **fails early** unless the build host has assembled native runtime binaries under:

```
desktop/vendor/<platform>-<arch>/bin/
  python[.exe], postgres[.exe], pg_ctl[.exe], initdb[.exe],
  createdb[.exe], psql[.exe], redis-server[.exe],
  rabbitmq-server[.exe], rabbitmqctl[.exe], ffmpeg[.exe], ffprobe[.exe],
  llama-server[.exe], whisper-cli[.exe]
```

These executables must be genuinely portable and include their supporting libraries and resources: the Python 3.12 standard library and all installed Viralo dependencies, PostgreSQL's `share` tree, Erlang/RabbitMQ's scripts and plugins, video codecs, fonts, and the native inference runtimes. The preflight now verifies that bundled Python can import all backend entrypoints, but it cannot prove native dependencies are portable. A copied system binary without its associated files will fail. Do **not** distribute an Electron installer merely because electron-builder succeeded: verify installation on clean systems, restart/recovery, real clip processing, and model inference on each target OS. On Windows, RabbitMQ `.bat` launch scripts are supported; they still require Erlang and their packaged relative dependencies.

The Linux `.deb` is built locally under `desktop/dist/`; reproducible native-binary staging and clean-machine portability tests remain. macOS and Windows releases have **not** been built or verified and need platform-specific bundled runtimes. YouTube PO-token fetching is disabled for desktop until its provider can be bundled, which may limit YouTube imports. Some video-generation, social publishing, OAuth, model download, and trend/stock-media features inherently rely on the internet or external APIs, even when the app and model run locally. The desktop Veroagen UI is pointed at a same-origin path, but no matching backend is present in this repository.

## Architecture decision

Keep PostgreSQL and the existing HTTP services for compatibility: migrations use PostgreSQL-specific SQL and the app and workers use Redis and AMQP. The gateway forwards `/api/v1/video` and `/storage` to video, `/api/v1/agent` and `/ws` to agent, `/api/v1/platform` to platform, `/api/v1/workflow` to workflow, and `/mcp`, `/tools` and `/oauth/token` to the MCP service. Other `/api` routes go to core. MCP uses a locally generated API key saved in `userData/local/secrets.json`. Local model inference is enabled by `VIRALO_DESKTOP=1`, `VIRALO_LOCAL_MODEL`, and `VIRALO_LOCAL_LLM_URL` in `shared/shared/llm.py` and `services/agent/agent/llm.py`. This preserves Docker deployment and existing server workflows while making the new desktop runtime independent of Docker.
