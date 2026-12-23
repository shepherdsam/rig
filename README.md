# Local Ollama setup

Ollama server for Pi. Both services start and stop by hand. Nothing starts at login.

## Install on a new Mac

```
git clone git@github.com:shepherdsam/ollama-ctl.git ~/serv/ollama
cd ~/serv/ollama
./install.sh
```

`install.sh` is idempotent and safe to rerun after a crash. It checks for macOS on Apple Silicon, warns when disk space is below the recommended size, installs missing tools with Homebrew (brew, git, node, ollama), fast-forwards a clean git checkout, links `~/.local/bin/ollama-ctl` to the repo copy, adds `~/.local/bin` to PATH in `~/.zshrc`, writes `~/.ollama/ollama.env`, merges the Pi extension into `~/.pi/agent/settings.json` when that file exists, installs `~/.ollama/preload.sh` from the repo template unless you customized it, pulls `muse-glimmer-1.5:30b-nvfp4` when missing, starts the stack, waits for the model to load, and sends one chat request through the proxy. It never touches launchd, cron, login items, or the macOS firewall.

## Files

- `install.sh` sets up a new Mac and converges an existing install.
- `ollama-ctl` starts, stops, restarts, and reports the two services.
- `usage-proxy.mjs` listens on `USAGE_PROXY_HOST:USAGE_PROXY_PORT` (default `127.0.0.1:11435`), forwards to `USAGE_PROXY_UPSTREAM` (default `http://127.0.0.1:11434`), and records token counts to `~/.ollama/usage.jsonl`.
- `preload.sh` is the template for `~/.ollama/preload.sh`. It keeps the models in `MODELS` resident.
- `usage-report.mjs` buckets that log by hour or day.
- `usage-chart.mjs` draws the same buckets as a terminal bar chart.
- `AGENTS.md` holds the operator rules and the current state.

## Start and stop

`~/.local/bin/ollama-ctl` is a symlink to `ollama-ctl`, and `~/.local/bin` is on PATH. Run it from any directory.

```
ollama-ctl start
ollama-ctl stop
ollama-ctl restart
ollama-ctl status
```

`start` starts Ollama with the tuning from `~/.ollama/ollama.env` (see Configuration below). It waits for `127.0.0.1:11434` to answer, starts the proxy, and runs `~/.ollama/preload.sh` in the background so every model in `MODELS` stays resident. `stop` stops the proxy first, then Ollama. `status` prints one line per service and the count of loaded models.

`start` and `stop` are idempotent. A service that is already running is left alone; a service that is not running reports `not running`. Both return status 0.

The pidfiles are `~/.ollama/ollama.pid` and `~/.ollama/usage-proxy.pid`. Logs go to `~/.ollama/ollama.log`, `~/.ollama/usage-proxy.log`, and `~/.ollama/preload.log`.

Example status output:

```
ollama       running  pid 29573  http://127.0.0.1:11434   models 1
usage-proxy  running  pid 29733  http://0.0.0.0:11435
LAN URL: http://192.168.1.20:11435
```

## Configuration

All tuning lives in `~/.ollama/ollama.env`, which `ollama-ctl` reads on each run. A variable already set in the shell wins over the file, so a one-off override is just `OLLAMA_CONTEXT_LENGTH=65536 ollama-ctl restart`. `install.sh` seeds the defaults below on a new install and only adds missing keys on reruns, so edits are preserved.

| Variable | Default | Effect |
| --- | --- | --- |
| `OLLAMA_CONTEXT_LENGTH` | `131072` | Server-wide default context window, and the `num_ctx` `preload.sh` loads models with. Unset it (remove the line) to let Ollama pick its own default. |
| `OLLAMA_FLASH_ATTENTION` | `1` | Passed to `ollama serve`. Set to `0` to disable. |
| `OLLAMA_KV_CACHE_TYPE` | `q8_0` | Passed to `ollama serve`. Ollama accepts `f32`, `f16`, `q8_0`, `q4_0`, and others. |
| `USAGE_PROXY_HOST` | `0.0.0.0` (set by install) | Proxy bind address. `127.0.0.1` for loopback only. |
| `USAGE_PROXY_PORT` | `11435` | Proxy listen port. |
| `USAGE_PROXY_UPSTREAM` | `http://127.0.0.1:11434` | Where the proxy forwards. |

Changing any of these needs `ollama-ctl restart`. The context window only takes effect when the model (re)loads, and `start` runs `preload.sh`, so a restart is enough. To change just the context for one model, send `num_ctx` in the request instead; Ollama reloads that model at the new window.

Pi reads the context window from `/api/ps` for a loaded model, so it follows whatever `OLLAMA_CONTEXT_LENGTH` set. Before any model is loaded, the Pi extension uses `OLLAMA_CONTEXT_LENGTH` from the Pi process environment if set, and otherwise a conservative 32768, since the server default is not knowable from the API.

## LAN sharing

Ollama itself stays on `127.0.0.1:11434`. LAN clients reach the usage proxy on `0.0.0.0:11435`, which forwards to Ollama and logs usage. Both APIs are available:

- `http://<mac-lan-ip>:11435` for `/api/*`
- `http://<mac-lan-ip>:11435/v1` for OpenAI clients

`install.sh` sets `USAGE_PROXY_HOST=0.0.0.0` in `~/.ollama/ollama.env`. `ollama-ctl` reads that file on each run; variables already set in the shell win. The proxy reads `USAGE_PROXY_HOST` (default `127.0.0.1`), `USAGE_PROXY_PORT` (default `11435`), and `USAGE_PROXY_UPSTREAM` (default `http://127.0.0.1:11434`). `ollama-ctl start` and `ollama-ctl status` print the LAN URL when the proxy is bound to `0.0.0.0`.

There is no authentication. Use LAN sharing only on a trusted network and never expose port 11435 to the internet.

On macOS, allow incoming connections for the node binary that runs the proxy in System Settings > Network > Firewall > Options. `install.sh` prints the resolved node path. This repo never changes firewall settings.

To go back to loopback-only, set `USAGE_PROXY_HOST=127.0.0.1` in `~/.ollama/ollama.env` and run `ollama-ctl restart`.

## How a turn flows

```
Pi session
    |
    v
extensions/ollama.ts
    | probes 127.0.0.1:11435 unless OLLAMA_BASE_URL is set, uses it when it answers
    | /api/tags, /api/ps, /api/show build the model list
    v
usage-proxy.mjs :11435  -- forward -->  Ollama :11434  -->  model runner
    | bound to USAGE_PROXY_HOST (127.0.0.1 or 0.0.0.0 on a LAN)
    |
    | inference paths only: parse token counts
    v
~/.ollama/usage.jsonl  -->  usage-report.mjs
```

The extension talks to Ollama directly on `127.0.0.1:11434` when the proxy is not running, so Pi still works with the proxy stopped. Inference paths are `/api/generate`, `/api/chat`, `/v1/chat/completions`, and `/v1/completions`. Every other path passes through unlogged. The proxy adds `stream_options.include_usage` to streaming `/v1/*` requests so the final server-sent events chunk carries usage. Missing token counts are logged as `null`, never estimated.

## Usage report

```
node usage-report.mjs hour
node usage-report.mjs day
node usage-report.mjs hour --since 2026-12-21T00:00:00Z --model muse-glimmer-1.5:30b-nvfp4
```

The report prints one row per bucket with request count, prompt tokens, completion tokens, total tokens, cached tokens, and generation seconds.

## Usage chart

```
node usage-chart.mjs hour
node usage-chart.mjs day --width 60
node usage-chart.mjs hour --since 2026-12-21T00:00:00Z --model muse-glimmer-1.5:30b-nvfp4
```

One horizontal bar per bucket, scaled to the largest bucket and split into cached prompt, new prompt, and completion tokens. It takes the same `hour|day`, `--since`, and `--model` options as `usage-report.mjs`, plus `--width` and `--no-color`. Colors are used only when stdout is a TTY.

## Pi

Pi finds the provider through `extensions/ollama.ts`, loaded from the `extensions` entry in `~/.pi/agent/settings.json`. There is no `ollama` entry in `~/.pi/agent/models.json`. Check the catalog with `pi --list-models ollama`. Run `ollama-ctl start` before Pi so the proxy is up and turns are logged.

By default the extension probes `http://127.0.0.1:11435` and falls back to `http://127.0.0.1:11434`. Set `OLLAMA_BASE_URL` to point Pi at another server or at the LAN proxy:

```
OLLAMA_BASE_URL=http://192.168.86.46:11435 pi
```

It applies to both the model catalog (`/api/*`) and inference (`/v1`), and overrides the local probe, so a local proxy is not consulted. A trailing `/v1` or trailing slash is accepted and stripped. The value is read once when Pi loads the extension, so restart Pi after changing it. With the variable unset or empty, the probe and fallback above are unchanged.

Context length comes from `/api/ps` for a loaded model. When no model is loaded, the extension uses `OLLAMA_CONTEXT_LENGTH` from the Pi process environment if set, and otherwise falls back to 32768. The model's trained context (1048576 for Glimmer) is never advertised: Ollama truncates prompts above the window the runner reserved.
