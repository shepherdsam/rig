# Ollama setup

Local Ollama server for Pi, on this Mac only. This directory is scratch space for Ollama work. The config lives outside it.

## Persistence

SentinelOne quarantined this machine after an agent installed a login item, so follow these rules.

- Never create, edit, move, or `launchctl load` / `bootstrap` / `enable` a LaunchAgent, LaunchDaemon, cron entry, login item, or anything under `~/Library/LaunchAgents`, `/Library/LaunchAgents`, or `/Library/LaunchDaemons`. Leave the existing `sh.ollama.preload` and `sh.ollama.usage-proxy` alone.
- Write the program only. Print the plist or the exact command, then stop. The user installs it from Terminal.
- A long-running helper runs in the foreground, or in the user's terminal or herdr session. Do not register it with launchd.
- Do not point a new plist at `~/.nvm/**/bin/node`. That binary is debuggable by design. Use a binary without those entitlements, the way `sh.brew.ollama` points at the Homebrew `ollama` binary, and let the user install it.

## Current state

- `ollama-ctl` from `/Users/samshe/serv/ollama` manages both services manually. It makes no launchd or brew services calls. `~/.local/bin/ollama-ctl` is a symlink to the script, and `~/.local/bin` is on PATH, so `ollama-ctl` works from any directory. The script resolves symlinks before locating `usage-proxy.mjs`.
- `ollama-ctl start` starts Ollama 0.40.25, which listens on `127.0.0.1:11434` only. `ollama-ctl stop` leaves a launchd-owned process on 11434 alone so the old brew agent can be removed without killing the server.
- One model is installed: `muse-glimmer-1.5:30b-nvfp4`. It is 19 GB and uses the MLX runner. Do not assume a second model exists.
- `ollama-ctl start` launches `~/.ollama/preload.sh` in the background after ollama is up and logs to `~/.ollama/preload.log`, so the configured models stay resident. `preload.sh` posts `keep_alive: -1` for each name in its `MODELS` list. Edit `MODELS` in the script only. `keep_alive` must be a JSON number. A string `"-1"` fails with `time: missing unit in duration`.
- Pi lists Ollama models dynamically. `~/.pi/agent/models.json` has no `ollama` entry and holds only the static `rapid-mlx` and `rec` providers. The extension is `extensions/ollama.ts` in this repo, loaded via the `extensions` entry in `~/.pi/agent/settings.json`. Verify with `pi --list-models ollama`.
- The extension takes `id`/`name` and capabilities from `GET /api/tags`, thinking levels from `POST /api/show`, and `contextWindow` from `GET /api/ps` for a loaded model. For an unloaded model it falls back to 262144, the top video memory tier for 48 GiB or more. Glimmer's trained context is 1,048,576, but the runner uses 262144. Never advertise 1048576 to Pi. Ollama truncates prompts above the runner context.

## Rules of thumb

- Do not bind Ollama to `0.0.0.0`. A manual `ollama serve` with that setting was stopped. The `ollama-ctl` server on loopback is the only intended server.
- To add a model, run `ollama pull` for it and add its exact name to `MODELS` in `~/.ollama/preload.sh`. You do not need to edit `models.json`. The extension reads the model from `/api/tags`.
- To change the context window, add `OLLAMA_CONTEXT_LENGTH` to the `env` line in `ollama-ctl` where ollama is started. Then `/api/ps` and Pi agree. Ollama 0.40.25 has no `ollama serve --preload` flag.
- `ollama list` shows installed models, not loaded ones. Check loaded models with `curl http://127.0.0.1:11434/api/ps` before trusting `ollama list`.
- `pi --list-models ollama` passing does not prove a working turn. Run one real prompt through the model before declaring a change done.

## Usage tracking

Ollama keeps no usage totals. It has no `/api/stats` endpoint and writes no token counts to `~/.ollama/ollama.log`. Token counts exist only in each inference response, so a loopback proxy records them.

- `usage-proxy.mjs` listens on 127.0.0.1:11435, forwards to 11434, and appends one JSON line per inference request to `~/.ollama/usage.jsonl`. Non-inference paths pass through unlogged. It injects `stream_options.include_usage` on streaming `/v1/*` requests so the final server-sent events chunk carries usage. Missing counts are `null`, never estimated.
- `usage-report.mjs [hour|day] [--since <ISO>] [--model <name>]` buckets the log into requests, prompt/completion/total/cached tokens, and generation seconds.
- `extensions/ollama.ts` probes 11435 at startup and uses it when it answers. Otherwise it talks to 11434 directly. Run `ollama-ctl start` before Pi to have a session logged.
- `ollama-ctl start|stop|status|restart` runs both services with `nohup` and tracks them with `~/.ollama/ollama.pid` and `~/.ollama/usage-proxy.pid`. Logs go to `~/.ollama/ollama.log` and `~/.ollama/usage-proxy.log`. `ollama-ctl start` also runs `preload.sh` so `MODELS` stay resident. Nothing is registered with launchd.
