# Local model setup

Ollama or oMLX server for Pi, selected by `ENGINE`. Both services start and stop by hand. Nothing starts at login.

## Install on a new Mac

```
git clone git@github.com:shepherdsam/ollama-ctl.git ~/serv/ollama
cd ~/serv/ollama
./install.sh
```

`install.sh` is idempotent and safe to rerun after a crash. It checks for macOS on Apple Silicon (15+ for oMLX), warns when disk space is below the recommended size (Ollama only), installs missing tools with Homebrew (brew, git, node, plus ollama or the `jundot/omlx` tap and omlx formula), fast-forwards a clean git checkout, links `~/.local/bin/ollama-ctl` to the repo copy, adds `~/.local/bin` to PATH in `~/.zshrc`, writes `~/.ollama/ollama.env`, merges the Pi extension into `~/.pi/agent/settings.json` when that file exists, installs `~/.ollama/preload.sh` from the repo template unless you customized it, pulls `muse-glimmer-1.5:30b-nvfp4` when missing (Ollama only), starts the stack, waits for the model to load, and sends one chat request through the proxy. It never touches launchd, cron, login items, or the macOS firewall.

Set `ENGINE=omlx` in the shell before running `./install.sh` for oMLX. With no variable, `install.sh` reads `ENGINE` from an existing `~/.ollama/ollama.env`, so rerunning `./install.sh` converges the engine already configured, and either way the resolved value is written back to the file. oMLX install taps `jundot/omlx`, runs `brew trust jundot/omlx`, and installs `jundot/omlx/omlx`. After install, the stack takes `ENGINE` from `~/.ollama/ollama.env` (shell still wins per run).

## Files

- `install.sh` sets up a new Mac and converges an existing install.
- `ollama-ctl` starts, stops, restarts, and reports the two services.
- `usage-proxy.mjs` listens on `USAGE_PROXY_HOST:USAGE_PROXY_PORT` (default `127.0.0.1:11435`), forwards to `USAGE_PROXY_UPSTREAM` (default `http://127.0.0.1:$ENGINE_PORT`), and records token counts, with an `engine` field, to `~/.ollama/usage.jsonl`.
- `preload.sh` is the template for `~/.ollama/preload.sh`. It keeps the models in `MODELS` (ollama) or `MODELS_OMLX` (omlx) resident.
- `omlx-settings.mjs` runs from `ollama-ctl start` (while oMLX is stopped). It merges each `~/.omlx/models/<id>/omlx-settings.json` into `~/.omlx/model_settings.json` once per file content and records the hash in `~/.ollama/omlx-settings-applied.json`. Delete an entry there to reapply.
- `usage-report.mjs` buckets that log by hour or day, and filters by `--model` or `--engine`.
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

`start` starts the engine (Ollama on `127.0.0.1:11434`, or oMLX via `omlx serve --host 127.0.0.1 --port $OMLX_PORT`, default 8000) with the tuning from `~/.ollama/ollama.env` (see Configuration below). It waits for the engine health endpoint, starts the proxy, and runs `~/.ollama/preload.sh` in the background so every configured model stays resident. `stop` stops the proxy first, then the engine. `status` prints one line per service and the count of loaded models.

oMLX health is `GET /health` accepting 200 or 503 (bound but pinned models still loading). `omlx serve` is foreground only; never use `omlx start`, which goes through brew services or the macOS app. oMLX models are directories under `~/.omlx/models` (added via the admin UI, there is no pull CLI) and pinned models auto-load at startup from `~/.omlx/settings.json`.

Recommended uncensored model pair (ships `omlx-settings.json`, which turns on DFlash2 and xhigh reasoning on start):

```bash
uvx --from huggingface_hub hf download jongstra/Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX \
  --local-dir ~/.omlx/models/Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX
uvx --from huggingface_hub hf download kaisers/Muse-Glimmer-1.5-30B-DFlash2-MLX-4bit \
  --local-dir ~/.omlx/models/Muse-Glimmer-1.5-30B-DFlash2-MLX-4bit
ollama-ctl restart
```

oMLX ignores a settings file inside the model dir, so `omlx-settings.mjs` copies its values into `~/.omlx/model_settings.json` before oMLX starts. Verify DFlash with `grep "DFlash drafter attached" ~/.ollama/omlx.log`.

### Tuning a 32 GB Mac

Measured on this M2 Max with the pair above, 160 output tokens, low reasoning: oMLX single-stream is 34 to 48 tok/s (about the same as Ollama's 42 to 46 tok/s on the NVFP4 build), and four concurrent requests reach about 61 tok/s aggregate against about 38 tok/s for Ollama. One measurement per configuration, spread not recorded, so treat these as indicative. oMLX's throughput win is continuous batching under parallel load, not single-stream speed. The 0.8.9 post's 27 to 50 tok/s Glimmer figure is the four-request case, and its Prefill Accelerator V2 needs an NVIDIA helper PC.

The memory guard abort (`usage 19.3 GB, abort threshold 19.1 GB`) happens when other apps shrink the balanced-tier dynamic ceiling below the loaded model. Current settings that fix it:

- `model_settings.json` for the served model: `skip_vision_encoder: true` (drops the vision tower, about 1.7 GB; model memory went 20.7 GB to 18.9 GB, text-only input) and `max_context_window: 131072` (matches the Pi cap; unset means the 1,048,576 native window).
- `settings.json`: `memory.memory_guard_tier: "aggressive"` (ceiling rose to 25.2 GB, hard watermark about 24.7 GB against 18.9 GB in use). Aggressive keeps 2% of RAM for the OS and may push up to half of other apps' active memory into the compressor.

What SSD does and does not buy: the SSD cache stores KV prefix blocks (cold tier, about 125 GB auto limit, `hot_cache_max_size = 0` means SSD-only). A repeated 3,280-token prompt restored 3,278 tokens from SSD with TTFT 0.14 s against 16.76 s cold. Weights stay in RAM: 16.14 GB target plus the 1.67 GB DFlash drafter. Glimmer is dense, so MoE expert offload does not apply; lowering memory further means a smaller quant, disabling DFlash (about 1.7 GB, slower), or the Splash external engine, which fits context to a memory budget but still keeps dense weights resident. Active request KV for Glimmer is about 13 KB per token (13 full-attention layers plus sliding-window layers), so 131K context adds about 1.7 GB.

Set `skip_vision_encoder` back to `false` in the admin UI if you need image input, at the cost of that 1.7 GB.

`start` and `stop` are idempotent. A service that is already running is left alone; a service that is not running reports `not running`. Both return status 0.

The pidfiles are `~/.ollama/<engine>.pid` and `~/.ollama/usage-proxy.pid`. Logs go to `~/.ollama/<engine>.log`, `~/.ollama/usage-proxy.log`, and `~/.ollama/preload.log`.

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
| `ENGINE` | `ollama` | Inference server: `ollama` or `omlx`. Anything else exits 2. Shell wins over `ollama.env`. |
| `OMLX_PORT` | `8000` | oMLX listen port (loopback only). |
| `OMLX_API_KEY` | random hex, set by install | oMLX main API key. Seeds admin sign-in for `http://<lan-ip>:11435/admin`; the proxy adds it to inference requests that arrive keyless. Stored in `ollama.env` with mode 600. |
| `OMLX_HOST` | `127.0.0.1` | Optional direct bind for oMLX, such as `0.0.0.0`. A non-loopback value requires `OMLX_API_KEY` and an incoming-connections allowance for oMLX's Python in the macOS firewall. |
| `OLLAMA_CONTEXT_LENGTH` | `131072` | Server-wide default context window, and the `num_ctx` `preload.sh` loads models with. Unset it (remove the line) to let Ollama pick its own default. Ollama only. |
| `OLLAMA_FLASH_ATTENTION` | `1` | Passed to `ollama serve`. Set to `0` to disable. Ollama only. |
| `OLLAMA_KV_CACHE_TYPE` | `q8_0` | Passed to `ollama serve`. Ollama accepts `f32`, `f16`, `q8_0`, `q4_0`, and others. Ollama only. |
| `USAGE_PROXY_HOST` | `0.0.0.0` (set by install) | Proxy bind address. `127.0.0.1` for loopback only. |
| `USAGE_PROXY_PORT` | `11435` | Proxy listen port. |
| `USAGE_PROXY_UPSTREAM` | `http://127.0.0.1:$ENGINE_PORT` | Where the proxy forwards. An explicit value wins for the proxy only. |

Changing any of these needs `ollama-ctl restart`. The context window only takes effect when the model (re)loads, and `start` runs `preload.sh`, so a restart is enough. To change just the context for one model, send `num_ctx` in the request instead; Ollama reloads that model at the new window.

Pi reads the context window from `/api/ps` for a loaded model, so it follows whatever `OLLAMA_CONTEXT_LENGTH` set. Before any model is loaded, the Pi extension uses `OLLAMA_CONTEXT_LENGTH` from the Pi process environment if set, and otherwise a conservative 32768, since the server default is not knowable from the API.

## LAN sharing

Ollama and oMLX themselves stay on loopback (`127.0.0.1:11434` or `127.0.0.1:$OMLX_PORT`). LAN clients reach the usage proxy on `0.0.0.0:11435`, which forwards to the engine and logs usage. oMLX is OpenAI-only, so use the `/v1` URL for it.

- `http://<mac-lan-ip>:11435` for `/api/*`
- `http://<mac-lan-ip>:11435/v1` for OpenAI clients
- `http://<mac-lan-ip>:11435/admin` for the oMLX admin UI (oMLX engine only). Sign in with `OMLX_API_KEY` from `~/.ollama/ollama.env`.

`install.sh` sets `USAGE_PROXY_HOST=0.0.0.0` in `~/.ollama/ollama.env`. `ollama-ctl` reads that file on each run; variables already set in the shell win. The proxy reads `USAGE_PROXY_HOST` (default `127.0.0.1`), `USAGE_PROXY_PORT` (default `11435`), and `USAGE_PROXY_UPSTREAM` (default `http://127.0.0.1:$ENGINE_PORT`). `ollama-ctl start` and `ollama-ctl status` print the LAN URL when the proxy is bound to `0.0.0.0`.

Inference through the proxy has no authentication. The oMLX admin UI and its API do: they need the `OMLX_API_KEY` login or Bearer token, because the proxy never stamps that key on `/admin/*` paths. Use LAN sharing only on a trusted network and never expose port 11435 to the internet. oMLX itself stays on loopback; binding `OMLX_HOST=0.0.0.0` also needs the macOS firewall to allow incoming connections for oMLX's Python binary (System Settings > Network > Firewall > Options), which is blocked by default here.

On macOS, allow incoming connections for the node binary that runs the proxy in System Settings > Network > Firewall > Options. `install.sh` prints the resolved node path. This repo never changes firewall settings.

To go back to loopback-only, set `USAGE_PROXY_HOST=127.0.0.1` in `~/.ollama/ollama.env` and run `ollama-ctl restart`.

## How a turn flows

```
Pi session
    |
    v
extensions/ollama.ts
    | detects engine: OMLX_BASE_URL, proxy as oMLX, proxy as Ollama, direct 8000, direct 11434
    | ollama: /api/tags, /api/ps, /api/show; omlx: /v1/models, /v1/models/status
    v
usage-proxy.mjs :11435  -- forward -->  engine :11434 or :8000  -->  model runner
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
node usage-report.mjs day --engine omlx
```

The report prints one row per bucket with request count, prompt tokens, completion tokens, total tokens, cached tokens, and generation seconds.

## Usage chart

```
node usage-chart.mjs hour
node usage-chart.mjs day --width 60
node usage-chart.mjs hour --since 2026-12-21T00:00:00Z --model muse-glimmer-1.5:30b-nvfp4
```

One horizontal bar per bucket, scaled to the largest bucket and split into cached prompt, new prompt, and completion tokens. It takes the same `hour|day`, `--since`, `--model`, and `--engine` options as `usage-report.mjs`, plus `--width` and `--no-color`. Colors are used only when stdout is a TTY.

## Pi

Pi finds the provider through `extensions/ollama.ts`, loaded from the `extensions` entry in `~/.pi/agent/settings.json`. There is no `ollama` entry in `~/.pi/agent/models.json`. Check the catalog with `pi --list-models ollama` or `pi --list-models omlx`. Run `ollama-ctl start` before Pi so the proxy is up and turns are logged.

By default the extension auto-detects the engine in the order above. Set `OLLAMA_BASE_URL` (ollama only) or `OMLX_BASE_URL` (omlx only) to point Pi at another server or at the LAN proxy:

```
OLLAMA_BASE_URL=http://192.168.86.46:11435 pi
```

It applies to both the model catalog and inference (`/v1`), and overrides local probing. A trailing `/v1` or trailing slash is accepted and stripped. The value is read once when Pi loads the extension, so restart Pi after changing it. With the variables unset or empty, auto-detection above is unchanged.

For Ollama, context length comes from `/api/ps` for a loaded model. When no model is loaded, the extension uses `OLLAMA_CONTEXT_LENGTH` from the Pi process environment if set, and otherwise falls back to 32768. The model's trained context (1048576 for Glimmer) is never advertised: Ollama truncates prompts above the window the runner reserved. For oMLX, context length comes from `/v1/models/status` `max_context_window`, falling back to `max_model_len`, then 32768, capped at 131072 or `OMLX_CONTEXT_WINDOW` when set. oMLX reports the 1,048,576 trained window; the cap keeps Pi compacting at a prefill a 32 GB Mac can serve. oMLX helper models (`is_helper`, such as DFlash drafters) and hidden models are filtered from the catalog.
