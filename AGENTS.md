# Local model setup

Local oMLX (or Ollama) server for Pi, one profile per machine. This directory holds the source for the stack. Runtime config lives in `~/.rig` (stack bookkeeping), while oMLX's own data stays in `~/.omlx`. The `rig` CLI detects the machine and applies its profile. Nothing starts at login.

## Persistence

SentinelOne quarantined a Mac after an agent installed a login item, so follow these rules.

- Never create, edit, move, or `launchctl load` / `bootstrap` / `enable` a LaunchAgent, LaunchDaemon, cron entry, login item, or anything under `~/Library/LaunchAgents`, `/Library/LaunchAgents`, or `/Library/LaunchDaemons`. Leave the existing `sh.ollama.preload` and `sh.ollama.usage-proxy` alone.
- Write the program only. Print the plist or the exact command, then stop. The user installs it from Terminal.
- A long-running helper runs in the foreground, or in the user's terminal or herdr session. Do not register it with launchd.
- Do not point a new plist at `~/.nvm/**/bin/node`. That binary is debuggable by design. Use a binary without those entitlements, the way `sh.brew.ollama` points at the Homebrew `ollama` binary, and let the user install it.

## Profiles

`PROFILE` comes from the shell, then `~/.rig/rig.env`, then detection. Detection is OS plus architecture plus RAM. Profile defaults fill only variables still unset after shell and `rig.env` load.

| Profile | Machine | Engine | Model |
| --- | --- | --- | --- |
| `m5-128` | Darwin arm64, 96 GiB RAM or more | oMLX | `Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX` |
| `m2-32` | Darwin arm64, less than 96 GiB RAM | oMLX | `Muse-Glimmer-1.5-30B-Ora-2.5bpw` |
| `xps-32` | Linux, 16 to 48 GiB RAM | TBD (llama or Ollama) | TBD |

`rig` and `install.sh` use the same detection rules. An unknown `PROFILE` or a profile with no engine default and no `ENGINE` exits 2.

## Current state (m2-32, this machine)

- `install.sh` at the repo root sets up a new machine and converges an existing install. It is idempotent: preflight by profile, install missing brew/git/node/omlx (macOS) or node only (`xps-32`), fast-forward a clean git checkout, link `~/.local/bin/rig`, add the `~/.local/bin` PATH line to `~/.zshrc` if absent (macOS only), write `~/.rig/rig.env` (converging `PROFILE` and `ENGINE`, seeding `OMLX_PORT`, `OMLX_API_KEY`, and `MODELS_OMLX` for both Mac profiles when absent), install `preload.sh` if absent or identical, register this repo as a local Pi package, start the stack, and send one direct chat request. On `xps-32` it stops after config and linking.
- `rig` manages the engine manually. It makes no launchd or brew services calls. `~/.local/bin/rig` is a symlink to the script, and `~/.local/bin` is on PATH, so `rig` works from any directory. The script resolves symlinks before locating `omlx-settings.mjs`.
- `rig` loads `~/.rig/rig.env` on each run without overriding variables already set in the shell. `ENGINE` must be `omlx` or `ollama`. `OMLX_PORT` defaults to `8000`, `OMLX_HOST` to `0.0.0.0` on the Mac profiles (fallback `127.0.0.1` when unset). A non-loopback `OMLX_HOST` requires `OMLX_API_KEY`. Ollama tuning is configured the same way: `OLLAMA_CONTEXT_LENGTH` (default `131072` in install seeding), `OLLAMA_FLASH_ATTENTION` (default `1`), and `OLLAMA_KV_CACHE_TYPE` (default `q8_0`) are passed to `ollama serve`, and `OLLAMA_CONTEXT_LENGTH` is the `num_ctx` `preload.sh` requests. Change the file (or set the variable in the shell for a one-off run) and `rig restart`.
- `rig start` starts oMLX via `omlx serve --host ${OMLX_HOST:-0.0.0.0} --port ${OMLX_PORT:-8000}` (foreground `serve` only; never `omlx start`, which goes through brew services or the macOS app) or Ollama on `127.0.0.1:11434`. oMLX health is `GET /health` accepting 200 or 503 (bound but pinned models still loading). Pidfiles and logs are `omlx.pid`/`omlx.log` or `ollama.pid`/`ollama.log` by engine.
- `rig stop` stops the other engine too when this stack recorded its pidfile and it is not launchd's, so switching `ENGINE` does not leave the old server on its port. It leaves a launchd-owned process on 11434 alone.
- `rig start` launches `~/.rig/preload.sh` in the background after the engine is up and logs to `~/.rig/preload.log`. `preload.sh` is tracked in the repo and copied to `~/.rig/preload.sh` by `install.sh` only when absent or identical; a customized copy is left alone with a warning. For omlx it waits for `/health` 200-or-503 and POSTs `/v1/models/<name>/load` for each name in `MODELS_OMLX` (profile default `Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX` for `m5-128`, `Muse-Glimmer-1.5-30B-Ora-2.5bpw` for `m2-32`, empty for other profiles, overridable in the shell or `rig.env`; empty notes that pinned models auto-load from `~/.omlx/settings.json` and exits 0). oMLX has no `num_ctx` concept. For ollama it posts `keep_alive: -1` for each name in `MODELS`, plus `options.num_ctx` when `OLLAMA_CONTEXT_LENGTH` is set. `keep_alive` must be a JSON number. A string `"-1"` fails with `time: missing unit in duration`.
- This repo is a Pi package. `package.json` declares `pi.extensions` as `./extensions/rig.ts`. `install.sh` adds the repo path to `packages` in `~/.pi/agent/settings.json` and drops any pre-package bare `extensions` entry for `extensions/rig.ts`, so the extension loads once. Host packages are `peerDependencies`, not `dependencies`.
- Pi lists models dynamically. `~/.pi/agent/models.json` has no `ollama` entry. The extension auto-detects the engine: `OMLX_BASE_URL` as given (trailing slash and `/v1` stripped, no probe), then direct oMLX `127.0.0.1:8000` (`/v1/models` plus `/v1/models/status`), then direct Ollama `127.0.0.1:11434` (`/api/version`); if nothing answers it registers ollama with an empty catalog. `OLLAMA_BASE_URL` keeps its ollama-only meaning. Verify with `pi --list-models ollama` or `pi --list-models omlx`.
- The extension takes `id`/`name` and capabilities from `GET /api/tags`, thinking levels from `POST /api/show`, and `contextWindow` from `GET /api/ps` for a loaded Ollama model. For an unloaded model it uses `OLLAMA_CONTEXT_LENGTH` from the Pi process environment when set, else a conservative 32768 fallback. Glimmer's trained context is 1,048,576. Never advertise 1048576 to Pi for Ollama. Ollama truncates prompts above the runner context.
- For oMLX the extension uses `GET /v1/models` plus `GET /v1/models/status`, filters `model_type` to `llm`/`vlm`/null (status type as fallback) and drops `is_helper` (DFlash drafters) and `is_hidden`, takes `contextWindow` from the advertised window directly (`max_context_window ?? max_model_len ?? 32768`) and `maxTokens` from status `max_tokens` (32768 for every model measured), and reasoning from non-empty `reasoning_levels`. It registers provider `omlx` with `baseUrl ${base}/v1` and `apiKey` from `OMLX_API_KEY`, falling back to `omlx`. `refreshModels` re-fetches the catalog from the captured base URL; it does not re-detect, so start the engine before Pi or restart Pi after.

## Rules of thumb

- Do not bind Ollama to `0.0.0.0`. A manual `ollama serve` with that setting was stopped. The `rig` server on loopback is the only intended Ollama server. On both Mac profiles, oMLX binds `0.0.0.0` by default and inference is unauthenticated (`OMLX_ALLOW_UNAUTH_INFERENCE=1`), so inference is open on the LAN and over Tailscale. `/v1/models/status` and the admin UI still need `OMLX_API_KEY` as a Bearer token. The admin UI is at `http://<lan-ip>:8000/admin`, signing in with the same key. `rig start` sets `auth.allow_unauthenticated_inference` in `~/.omlx/settings.json` from `OMLX_ALLOW_UNAUTH_INFERENCE` (default `1` on Mac profiles, `0` requires the key for inference too). `rig status` prints the LAN URL. If the LAN does not answer, allow incoming connections for oMLX's Python binary in the macOS firewall.
- oMLX auth model in use: `auth.api_key` from `OMLX_API_KEY` (rig.env, mode 600), `auth.allow_unauthenticated_inference` false. Every oMLX path needs the key, including `/v1/models`, `/v1/models/status`, and `/v1/models/<id>/load`. `preload.sh` and the Pi extension read the key from `~/.rig/rig.env`. `install.sh` seeds a random `OMLX_API_KEY` when absent.
- To add a model, drop the model directory under `~/.omlx/models` (or add it via the admin UI), and optionally pin it in `~/.omlx/settings.json` or add its name to `MODELS_OMLX` in `preload.sh` (shell or `rig.env`). You do not need to edit `models.json`. The extension reads the model from `/v1/models`. For Ollama, run `ollama pull` and add its exact name to `MODELS` in `~/.rig/preload.sh` (and in the repo `preload.sh` template).
- To change the Ollama context window, set `OLLAMA_CONTEXT_LENGTH` in `~/.rig/rig.env` (or in the shell for a one-off) and run `rig restart`; `preload.sh` picks the same value up, so `/api/ps` and Pi agree. Unsetting it leaves the window to Ollama's own default.
- `ollama list` shows installed models, not loaded ones. Check loaded models with `curl http://127.0.0.1:11434/api/ps` before trusting `ollama list`.
- `pi --list-models omlx` passing does not prove a working turn. Run one real prompt through the model before declaring a change done.

## Engines and models

- Current install (m2-32, this machine): 32 GiB Darwin arm64, oMLX 0.8.9, `ENGINE=omlx`, `OMLX_PORT=8000`. Loaded model: `Muse-Glimmer-1.5-30B-Ora-2.5bpw` (GGUF, 8.88 GB / 8.9 GB), from HuggingFace repo `oracomputing/Muse-Glimmer-1.5-30B-Ora-GGUF`, downloaded into `~/.omlx/models/oracomputing/Muse-Glimmer-1.5-30B-Ora-GGUF/` (single `.gguf` file; oMLX discovers it and names the id from the file). Optional sibling 3.1bpw is 10.74 GB. `/v1/models/status` for Ora-2.5bpw: loaded, `llm`, `max_context_window` 256000, `max_tokens` 32768, reasoning levels low/medium/high/xhigh. `model_settings.json` sets `max_context_window` 256000 and `dflash_enabled` false. No DFlash drafter for Ora-2.5bpw; the GGUF repo ships a dflash `.gguf` but it is not used on this machine. Admin UI: `http://127.0.0.1:8000/admin`, login uses `OMLX_API_KEY` in `~/.rig/rig.env`.
- Per-model oMLX settings are applied by `omlx-settings.mjs`, which `rig start` runs while oMLX is stopped. It merges any `~/.omlx/models/<id>/omlx-settings.json` into `~/.omlx/model_settings.json` and records the source file's sha256 in `~/.rig/omlx-settings-applied.json`, so a later change made in the oMLX admin UI is not overwritten on restart. Delete that entry or the file to reapply. Unknown keys are filtered by oMLX's own `from_dict`; a local path in `dflash_draft_model` that does not exist disables DFlash with a warning. oMLX itself ignores a settings file inside the model dir, and its admin API needs a session or API key (loopback alone does not grant admin).
- Custom kernels: `GET /api/status` on this M2 reported all five kernel packages unavailable (attention, lowbit, oqh, quant_matmul, sparse_index false). Glimmer runs without DFlash on this machine.
- Memory and cache on this machine (verified in `~/.omlx/settings.json`): `memory.memory_guard_tier: "aggressive"`, cache `hot_cache_max_size: "0"` (SSD-only KV prefix cache, `ssd_cache_max_size: "auto"`), weights stay in RAM. `GET /api/status` reported `model_memory_max` about 24.5 GB.
- m5-128 profile example (not this machine): recommended model pair `jongstra/Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX` (uncensored QAD Q4 MLX, 16.5 GB, ships `omlx-settings.json` with DFlash2 and xhigh reasoning) plus `kaisers/Muse-Glimmer-1.5-30B-DFlash2-MLX-4bit` (1.71 GB drafter). Download both into `~/.omlx/models/<same name>` with `uvx --from huggingface_hub hf download <repo> --local-dir ~/.omlx/models/<name>`; `install.sh` prints these commands when no model is installed on `m5-128`.

## Usage tracking

Neither engine writes totals the old proxy read. oMLX keeps usage itself: `~/.omlx/stats.json` holds cumulative prompt, completion, cached, and request totals, `~/.omlx/usage.sqlite3` holds hourly buckets (`model_usage_hourly`), and `GET /api/status` reports totals since server start. Ollama keeps no totals. There is no proxy and no `~/.rig/usage.jsonl` anymore.

## Deferred

- `xps-32` (32 GB Omarchy XPS, Linux): engine not chosen yet. llama.cpp is the leading candidate. `install.sh` only links `rig` and writes config there for now.
