# Ollama setup

Local Ollama server for Pi, with optional LAN sharing through the usage proxy. This directory holds the source for the stack; runtime config lives in `~/.ollama`.

## Persistence

SentinelOne quarantined a Mac after an agent installed a login item, so follow these rules.

- Never create, edit, move, or `launchctl load` / `bootstrap` / `enable` a LaunchAgent, LaunchDaemon, cron entry, login item, or anything under `~/Library/LaunchAgents`, `/Library/LaunchAgents`, or `/Library/LaunchDaemons`. Leave the existing `sh.ollama.preload` and `sh.ollama.usage-proxy` alone.
- Write the program only. Print the plist or the exact command, then stop. The user installs it from Terminal.
- A long-running helper runs in the foreground, or in the user's terminal or herdr session. Do not register it with launchd.
- Do not point a new plist at `~/.nvm/**/bin/node`. That binary is debuggable by design. Use a binary without those entitlements, the way `sh.brew.ollama` points at the Homebrew `ollama` binary, and let the user install it.

## Current state

- `install.sh` at the repo root sets up a new Mac and converges an existing install. It is idempotent: preflight (macOS arm64 and disk warning), install missing brew/git/node/ollama, fast-forward a clean git checkout, link `~/.local/bin/ollama-ctl`, add the `~/.local/bin` PATH line to `~/.zshrc` if absent, write `~/.ollama/ollama.env` (seeding `USAGE_PROXY_HOST=0.0.0.0` plus `OLLAMA_CONTEXT_LENGTH`, `OLLAMA_FLASH_ATTENTION`, and `OLLAMA_KV_CACHE_TYPE` defaults only when absent), install `preload.sh` if absent or identical, merge the Pi extension into `~/.pi/agent/settings.json` when present, pull `muse-glimmer-1.5:30b-nvfp4` when missing, start the stack, wait for the model in `/api/ps`, and send one chat request through the proxy.
- `ollama-ctl` in this repo manages both services manually. It makes no launchd or brew services calls. `~/.local/bin/ollama-ctl` is a symlink to the script, and `~/.local/bin` is on PATH, so `ollama-ctl` works from any directory. The script resolves symlinks before locating `usage-proxy.mjs`.
- `ollama-ctl` loads `~/.ollama/ollama.env` on each run without overriding variables already set in the shell. `install.sh` writes `USAGE_PROXY_HOST=0.0.0.0` there so the proxy is reachable on the LAN. `USAGE_PROXY_PORT` (default `11435`) and `USAGE_PROXY_UPSTREAM` (default `http://127.0.0.1:11434`) are also read. Ollama tuning is configured the same way: `OLLAMA_CONTEXT_LENGTH` (default `131072`, unset leaves the server default to Ollama), `OLLAMA_FLASH_ATTENTION` (default `1`), and `OLLAMA_KV_CACHE_TYPE` (default `q8_0`) are passed to `ollama serve`, and `OLLAMA_CONTEXT_LENGTH` is the `num_ctx` `preload.sh` requests. Change the file (or set the variable in the shell for a one-off run) and `ollama-ctl restart`.
- `ollama-ctl start` starts Ollama 0.40.25, which listens on `127.0.0.1:11434` only. `ollama-ctl stop` leaves a launchd-owned process on 11434 alone so the old brew agent can be removed without killing the server. `ollama-ctl start` and `ollama-ctl status` print the LAN URL when the proxy host is `0.0.0.0`.
- One model is installed: `muse-glimmer-1.5:30b-nvfp4`. It is 19 GB and uses the MLX runner. Do not assume a second model exists.
- `ollama-ctl start` launches `~/.ollama/preload.sh` in the background after ollama is up and logs to `~/.ollama/preload.log`, so the configured models stay resident. `preload.sh` is tracked in the repo and copied to `~/.ollama/preload.sh` by `install.sh` only when absent or identical; a customized copy is left alone with a warning. It posts `keep_alive: -1` for each name in its `MODELS` list, plus `options.num_ctx` when `OLLAMA_CONTEXT_LENGTH` is set (from the environment or `~/.ollama/ollama.env`). Edit `MODELS` in the script only. `keep_alive` must be a JSON number. A string `"-1"` fails with `time: missing unit in duration`.
- Pi lists Ollama models dynamically. `~/.pi/agent/models.json` has no `ollama` entry and holds only the static `rapid-mlx` and `rec` providers. The extension is `extensions/ollama.ts` in this repo, loaded via the `extensions` entry in `~/.pi/agent/settings.json`. Verify with `pi --list-models ollama`.
- The extension takes `id`/`name` and capabilities from `GET /api/tags`, thinking levels from `POST /api/show`, and `contextWindow` from `GET /api/ps` for a loaded model. For an unloaded model it uses `OLLAMA_CONTEXT_LENGTH` from the Pi process environment when set, else a conservative 32768 fallback. Glimmer's trained context is 1,048,576. Never advertise 1048576 to Pi. Ollama truncates prompts above the runner context.

## Rules of thumb

- Do not bind Ollama to `0.0.0.0`. A manual `ollama serve` with that setting was stopped. The `ollama-ctl` server on loopback is the only intended Ollama server; LAN sharing happens only through the usage proxy on `0.0.0.0:11435`.
- To add a model, run `ollama pull` for it and add its exact name to `MODELS` in `~/.ollama/preload.sh` (and in the repo `preload.sh` template so new installs get it). You do not need to edit `models.json`. The extension reads the model from `/api/tags`.
- To change the context window, set `OLLAMA_CONTEXT_LENGTH` in `~/.ollama/ollama.env` (or in the shell for a one-off) and run `ollama-ctl restart`; `preload.sh` picks the same value up, so `/api/ps` and Pi agree. Unsetting it leaves the window to Ollama's own default. Ollama 0.40.25 has no `ollama serve --preload` flag.
- `ollama list` shows installed models, not loaded ones. Check loaded models with `curl http://127.0.0.1:11434/api/ps` before trusting `ollama list`.
- `pi --list-models ollama` passing does not prove a working turn. Run one real prompt through the model before declaring a change done.

## Usage tracking

Ollama keeps no usage totals. It has no `/api/stats` endpoint and writes no token counts to `~/.ollama/ollama.log`. Token counts exist only in each inference response, so a local proxy records them.

- `usage-proxy.mjs` listens on `USAGE_PROXY_HOST:USAGE_PROXY_PORT` (default `127.0.0.1:11435`; install sets `0.0.0.0`), forwards to `USAGE_PROXY_UPSTREAM` (default `http://127.0.0.1:11434`), and appends one JSON line per inference request to `~/.ollama/usage.jsonl`. Non-inference paths pass through unlogged. It injects `stream_options.include_usage` on streaming `/v1/*` requests so the final server-sent events chunk carries usage. Missing counts are `null`, never estimated. There is no auth: LAN sharing is trusted-LAN only. To return to loopback-only, set `USAGE_PROXY_HOST=127.0.0.1` in `~/.ollama/ollama.env` and run `ollama-ctl restart`.
- `usage-report.mjs [hour|day] [--since <ISO>] [--model <name>]` buckets the log into requests, prompt/completion/total/cached tokens, and generation seconds.
- `extensions/ollama.ts` probes 11435 at startup and uses it when it answers, else talks to 11434. `OLLAMA_BASE_URL`, when set and non-empty, overrides both with no probe or fallback, for the model catalog and inference. It is read at extension load, so restart Pi after changing it. Run `ollama-ctl start` before Pi to have a session logged.
- `ollama-ctl start|stop|status|restart` runs both services with `nohup` and tracks them with `~/.ollama/ollama.pid` and `~/.ollama/usage-proxy.pid`. Logs go to `~/.ollama/ollama.log` and `~/.ollama/usage-proxy.log`. `ollama-ctl start` also runs `preload.sh` so `MODELS` stay resident. Nothing is registered with launchd.
