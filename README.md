# Local model setup

One local model server per machine, picked by profile. The engine runs on loopback only, with no proxy in front of it. Nothing starts at login.

## Profiles

`rig` and `install.sh` detect the machine and apply its profile. `PROFILE` from the shell, then `~/.rig/rig.env`, overrides detection. Detection is by OS, architecture, and RAM.

| Profile | Machine | Engine | Model |
| --- | --- | --- | --- |
| `m5-128` | Apple Silicon Mac, 96 GiB RAM or more | oMLX | `Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX` |
| `m2-32` | Apple Silicon Mac, less than 96 GiB RAM | oMLX | `Muse-Glimmer-1.5-30B-Ora-2.5bpw` |
| `xps-32` | Linux, 16 to 48 GiB RAM | TBD (llama or Ollama) | TBD |

Profile defaults fill only variables that are still unset after shell and `rig.env` load, so an explicit `ENGINE`, `OMLX_PORT`, or `MODELS_OMLX` always wins. An unknown `PROFILE` exits 2.

## Install

```
git clone git@github.com:shepherdsam/rig.git ~/serv/rig
cd ~/serv/rig
./install.sh
```

`install.sh` is idempotent. It detects the profile, checks the OS and RAM for it, installs missing tools (Homebrew, git, node, and the `jundot/omlx` tap and formula on macOS), fast-forwards a clean git checkout, links `~/.local/bin/rig`, adds `~/.local/bin` to PATH in `~/.zshrc` (macOS only), writes `~/.rig/rig.env`, registers this repo as a local Pi package, installs `~/.rig/preload.sh` from the repo template unless you customized it, starts the stack, and sends one chat request. It never touches launchd, cron, login items, or the firewall. On `xps-32` it links `rig` and writes config, then stops. The engine for that machine is not wired up yet.

## Pi package

This repo is a Pi package. `package.json` declares `pi.extensions` as `./extensions/rig.ts`, and `install.sh` adds the repo path to `packages` in `~/.pi/agent/settings.json`. Pi then loads the extension on every start, from the local checkout, with no copy and no dependency install. Host packages (`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`) are declared as `peerDependencies`, not `dependencies`.

To use it from a different checkout, run `pi install /path/to/rig` or `pi -e /path/to/rig` for one invocation. `pi --list-models omlx` verifies the catalog.

## Files

- `install.sh` sets up a new machine and converges an existing install.
- `rig` starts, stops, restarts, and reports the engine.
- `preload.sh` is the template for `~/.rig/preload.sh`. It keeps `MODELS` (Ollama) or `MODELS_OMLX` (oMLX, profile default for `m5-128` and `m2-32`) resident.
- `omlx-settings.mjs` runs from `rig start` while oMLX is stopped. It merges each `~/.omlx/models/<id>/omlx-settings.json` into `~/.omlx/model_settings.json` once per file content and records the hash in `~/.rig/omlx-settings-applied.json`. Delete an entry there to reapply.
- `extensions/rig.ts` discovers models from the running server for Pi.
- `AGENTS.md` holds the operator rules and the current state.

## Start and stop

```
rig start
rig stop
rig restart
rig status
```

`start` runs the engine (`omlx serve --host 127.0.0.1 --port $OMLX_PORT`, default 8000, or `ollama serve` on `127.0.0.1:11434` when `ENGINE=ollama`), waits for its health endpoint, and runs `~/.rig/preload.sh` in the background. `stop` stops the engine and, when `ENGINE` changed, a tracked process from the other engine. `status` prints the engine line and the count of loaded models.

oMLX health is `GET /health` accepting 200 or 503 (bound but pinned models still loading). Use `omlx serve` only. `omlx start` goes through brew services or the macOS app. oMLX models are directories under `~/.omlx/models` (added via the admin UI, there is no pull CLI) and pinned models auto-load at startup from `~/.omlx/settings.json`.

On both Mac profiles, oMLX binds `0.0.0.0` by default, so inference is available on the LAN and over Tailscale at `http://<lan-ip>:$OMLX_PORT/v1`. Inference needs no key by default (`OMLX_ALLOW_UNAUTH_INFERENCE=1` sets `auth.allow_unauthenticated_inference` in `~/.omlx/settings.json` on each `rig start`); `/v1/models/status` and the admin UI still need `OMLX_API_KEY`. The admin UI is at `http://<lan-ip>:$OMLX_PORT/admin`, sign in with that key. `rig status` prints the LAN URL when the bind is non-loopback. Set `OMLX_ALLOW_UNAUTH_INFERENCE=0` to require the key for inference, or `OMLX_HOST=127.0.0.1`, then run `rig restart`. If the LAN does not answer, allow incoming connections for oMLX's Python binary in System Settings > Network > Firewall > Options.

Recommended `m2-32` model (Ora GGUF, 8.9 GB, 256000 context window, 32768 max tokens, low/medium/high/xhigh reasoning, no DFlash drafter):

```bash
uvx --from huggingface_hub hf download oracomputing/Muse-Glimmer-1.5-30B-Ora-GGUF \
  --local-dir ~/.omlx/models/oracomputing/Muse-Glimmer-1.5-30B-Ora-GGUF
rig restart
```

On `m2-32`, `~/.omlx/settings.json` uses `memory_guard_tier: "aggressive"`, `hot_cache_max_size: "0"` (SSD-only KV prefix cache, `ssd_cache_max_size: "auto"`), and weights stay in RAM. Custom kernels are unavailable on the measured M2 (attention, lowbit, oqh, quant_matmul, sparse_index).

Recommended `m5-128` pair (the Q4 build ships `omlx-settings.json`, which turns on DFlash2 and xhigh reasoning on start):

```bash
uvx --from huggingface_hub hf download jongstra/Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX \
  --local-dir ~/.omlx/models/Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX
uvx --from huggingface_hub hf download kaisers/Muse-Glimmer-1.5-30B-DFlash2-MLX-4bit \
  --local-dir ~/.omlx/models/Muse-Glimmer-1.5-30B-DFlash2-MLX-4bit
rig restart
```

oMLX ignores a settings file inside the model dir, so `omlx-settings.mjs` copies its values into `~/.omlx/model_settings.json` before oMLX starts. Verify DFlash with `grep "DFlash drafter attached" ~/.rig/omlx.log`.

Pidfiles are `~/.rig/<engine>.pid`. Logs go to `~/.rig/<engine>.log` and `~/.rig/preload.log`.

Example status output:

```
omlx         running  pid 2852   http://127.0.0.1:8000    models 1
```

## Configuration

All tuning lives in `~/.rig/rig.env`, read on each `rig` run. A variable set in the shell wins over the file, so a one-off override is just `OMLX_PORT=8001 rig restart`. `install.sh` seeds the defaults below on a new install and only adds missing keys on reruns, so edits are preserved. Changing any of these needs `rig restart`.

| Variable | Default | Effect |
| --- | --- | --- |
| `PROFILE` | detected | `m5-128`, `m2-32`, or `xps-32`. Supplies the engine and model defaults below. |
| `ENGINE` | profile default | Inference server: `omlx` or `ollama`. Anything else exits 2. |
| `OMLX_PORT` | `8000` | oMLX listen port (loopback only). |
| `OMLX_HOST` | `0.0.0.0` | Direct bind for oMLX. A non-loopback value requires `OMLX_API_KEY` for `/v1/models/status` and admin. |
| `OMLX_ALLOW_UNAUTH_INFERENCE` | `1` on Mac profiles | Opens `/v1` inference (and `/v1/models`) without a key. `0` requires `OMLX_API_KEY` for inference too. Applied to `~/.omlx/settings.json` on `rig start`. |
| `OMLX_API_KEY` | random hex, set by install | oMLX main API key. Gates `/v1/*`, `/v1/models/status`, and admin sign-in once set. Stored in `rig.env` with mode 600. |
| `MODELS_OMLX` | profile default | Space-separated model ids `preload.sh` loads on start. Empty means pinned models auto-load only. |
| `OLLAMA_CONTEXT_LENGTH` | `131072` (Ollama only) | Server-wide default context window, and the `num_ctx` `preload.sh` loads models with. Unset to let Ollama pick its own default. |
| `OLLAMA_FLASH_ATTENTION` | `1` | Passed to `ollama serve`. Set to `0` to disable. Ollama only. |
| `OLLAMA_KV_CACHE_TYPE` | `q8_0` | Passed to `ollama serve`. Ollama accepts `f32`, `f16`, `q8_0`, `q4_0`, and others. Ollama only. |

## Usage

oMLX keeps usage itself. `~/.omlx/stats.json` holds cumulative totals and `~/.omlx/usage.sqlite3` holds hourly buckets, and `GET /api/status` reports totals since server start. No proxy or log file is needed. Ollama keeps no totals. The old `usage-proxy.mjs`, `usage-report.mjs`, and `usage-chart.mjs` are gone.

## How a turn flows

```
Pi session
    |
    v
extensions/rig.ts (Pi package)
    | detects engine: OMLX_BASE_URL, direct 127.0.0.1:8000, direct 127.0.0.1:11434
    | ollama: /api/tags, /api/ps, /api/show; omlx: /v1/models, /v1/models/status
    v
engine :8000 or :11434  -->  model runner
```

## Pi

Pi finds the provider through `extensions/rig.ts`, loaded as a package from `~/.pi/agent/settings.json`. There is no `ollama` entry in `~/.pi/agent/models.json`. Check the catalog with `pi --list-models ollama` or `pi --list-models omlx`. Run `rig start` before Pi so the catalog is populated.

By default the extension probes direct oMLX on `127.0.0.1:8000` (requiring both `/v1/models` and `/v1/models/status`), then direct Ollama on `127.0.0.1:11434`. Nothing answering registers Ollama with an empty catalog. Set `OLLAMA_BASE_URL` (Ollama only) or `OMLX_BASE_URL` (oMLX only) to point Pi at another server:

```
OMLX_BASE_URL=http://192.168.86.46:8000 pi
```

It applies to both the model catalog and inference (`/v1`), and overrides local probing. A trailing `/v1` or trailing slash is accepted and stripped. The value is read once when Pi loads the extension, so restart Pi after changing it.

For Ollama, context length comes from `/api/ps` for a loaded model. When no model is loaded, the extension uses `OLLAMA_CONTEXT_LENGTH` from the Pi process environment if set, and otherwise falls back to 32768. The model's trained context (1048576 for Glimmer) is never advertised, because Ollama truncates prompts above the window the runner reserved. For oMLX, `contextWindow` comes from `/v1/models/status` `max_context_window`, falling back to `max_model_len`, then 32768, and `maxTokens` comes from status `max_tokens` (32768 for every model measured). The advertised window is used directly, so oMLX reports the 1,048,576 trained window. Helper models (`is_helper`, such as DFlash drafters) and hidden models are filtered from the catalog.
