# Handoff: rig profiles

Written 2026-12-30. Commit `63c78ab` on `main` (pushed). This file is the starting point for the two deferred machines. Read `README.md` and `AGENTS.md` first for the current design.

## Original goals

Refactor the repo around three profiles:

- A 128 GB Mac M5. Runs `Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX` with oMLX, basically how things were configured on that machine.
- A 32 GB Mac M2. Runs `Muse-Glimmer-1.5-30B-Ora-2.5bpw` with oMLX. Deferred.
- A 32 GB Omarchy XPS (Linux). Deferred.

Other original goals:

- Drop the usage proxy. oMLX tracks usage itself, so no proxy log is needed.
- Go back to basics and vanilla oMLX as much as possible. No redirecting the admin UI through a proxy.
- Investigate whether the Pi extension needs extra work to automatically detect models and metadata with oMLX.
- Keep the `rig` CLI and the `rig` config (`~/.rig/rig.env`).
- `rig` detects which system it is on and applies the appropriate profile.
- Decide whether a llama is needed when working on the XPS machine.

## Requested changes (in order)

1. Three profiles: 128 GB Mac M5 with `Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX` on oMLX, 32 GB Mac M2 with `Muse-Glimmer-1.5-30B-Ora-2.5bpw` on oMLX (deferred), 32 GB Omarchy XPS (deferred).
2. Keep the `rig` CLI and the `rig` config. Detect the system and apply the appropriate profile.
3. Drop the usage proxy. oMLX tracks usage itself.
4. Investigate whether the Pi extension needs extra work to automatically detect models and metadata with oMLX.
5. No admin redirect through the proxy. Go back to basics and vanilla as much as possible.
6. Only use the local Glimmer model for subagents.
7. Make the repo a Pi package, so Pi loads the extension automatically from the folder or repo.
8. All inference available from the network.
9. All defaults `0.0.0.0`, including `m2-32`.
10. Allow unauthenticated inference by default.
11. Commit and push.
12. Write this handoff with the original goals, to pass on to the deferred runs.

## What shipped (verified on the M5)

- Profile detection by OS, architecture, and RAM, in `rig`, `install.sh`, and `preload.sh`:
  - `m5-128`: Darwin arm64, 96 GiB RAM or more.
  - `m2-32`: Darwin arm64, less than 96 GiB RAM.
  - `xps-32`: Linux, 16 to 48 GiB RAM.
  - `PROFILE` from the shell, then `~/.rig/rig.env`, then detection. Profile defaults fill only variables still unset after shell and `rig.env` load.
- `m5-128` defaults: `ENGINE=omlx`, `OMLX_PORT=8000`, `OMLX_HOST=0.0.0.0`, `MODELS_OMLX=Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX`, unauthenticated inference on.
- `m2-32` defaults: `ENGINE=omlx`, `OMLX_PORT=8000`, `OMLX_HOST=0.0.0.0`, `MODELS_OMLX` empty (pinned models auto-load), unauthenticated inference on.
- `xps-32`: no engine default yet. `install.sh` links `rig`, writes config, and stops.
- The usage proxy and its report and chart scripts are deleted. oMLX keeps usage in `~/.omlx/stats.json` and `~/.omlx/usage.sqlite3`. `GET /api/status` reports totals since server start.
- Inference is direct to oMLX on `0.0.0.0:8000`. `OMLX_ALLOW_UNAUTH_INFERENCE=1` (default on Mac profiles) makes `rig start` set `auth.allow_unauthenticated_inference: true` in `~/.omlx/settings.json`. `/v1/models/status` and the admin UI still need `OMLX_API_KEY`. Set `OMLX_ALLOW_UNAUTH_INFERENCE=0` to require the key for inference too.
- The extension (`extensions/rig.ts`) probes direct `127.0.0.1:8000` (oMLX, requiring both `/v1/models` and `/v1/models/status`), then direct `127.0.0.1:11434` (Ollama). No proxy probing.
- oMLX metadata: `contextWindow` from status `max_context_window` (falling back to `max_model_len`), `maxTokens` from status `max_tokens` (32768 for every model measured, previously it wrongly equaled the context window), reasoning from `reasoning_levels`, `is_helper` and `is_hidden` dropped, `model_type` filter to `llm`/`vlm` with status as fallback.
- The repo is a Pi package. `package.json` declares `pi.extensions: ["./extensions/rig.ts"]` with host packages as `peerDependencies`. `install.sh` registers the repo path in `settings.packages` and drops the old bare `extensions` entry. Use `pi install /path/to/rig` or `pi -e /path/to/rig`.
- Verified on the M5: `rig restart` clean, one model loaded, `pi --list-models omlx` shows `max-out 32.8K`, chat reply `ready` from loopback and from the LAN IP with no key, DFlash attached in `~/.rig/omlx.log`.
- Live state found along the way: oMLX 0.8.9, served Glimmer reports `max_context_window: 1048576` and `max_tokens: 32768`. All five custom kernel packages reported available in `/api/status` on the M5 (full Xcode present). Do not assume the same on the M2.

## Deferred: 32 GB Mac M2 (`m2-32`)

The engine and network defaults are already wired. Only the model is open.

1. Clone this repo and run `./install.sh`. It should detect `m2-32`, install oMLX, seed `ENGINE=omlx` and `OMLX_PORT=8000`, and warn that the Ora model is deferred.
2. Find the exact model id for `Muse-Glimmer-1.5-30B-Ora-2.5bpw` (the directory name under `~/.omlx/models`, or the id in `/v1/models` after adding it via the admin UI at `http://127.0.0.1:8000/admin`). The repo only knows the display name, not the exact id.
3. Add it to `MODELS_OMLX` in `~/.rig/rig.env` (space-separated if more than one), or pin it in `~/.omlx/settings.json`. Then `rig restart`.
4. Verify: `rig status` shows `models 1`, `pi --list-models omlx` lists the Ora model, and one real chat turn replies. LAN inference should work with no key.
5. Check memory guard behavior on 32 GB before trusting defaults. The old 32 GB tuning notes in earlier docs (131072 cap, `skip_vision_encoder: true`) were stale for the M5 and are not in the repo anymore. Measure `GET /api/status` (`model_memory_used`) and adjust `memory.memory_guard_tier` in `~/.omlx/settings.json` only if the server aborts.
6. Update `AGENTS.md` (Current state and the `m2-32` table row) and this file with the exact model id and any M2-specific settings. Commit and push.

## Deferred: 32 GB Omarchy XPS (`xps-32`)

The engine is undecided. llama.cpp is the leading candidate. `install.sh` currently only links `rig` and writes config on Linux.

1. Clone this repo and run `./install.sh`. It should detect `xps-32` and stop after linking `rig` (node only, no brew).
2. Decide the engine: llama.cpp server (`llama-server`) or Ollama. Record the decision and the reason in `AGENTS.md`.
3. Wire it in:
   - `rig`: add an engine case (start function, health check, pidfile/log names) and a profile default for `xps-32` (`ENGINE=...`, port).
   - `preload.sh`: add a branch that loads the chosen model and keeps it resident.
   - `install.sh`: install the engine and the model, seed `ENGINE` and engine tuning for `xps-32`, and run a direct chat test (not through any proxy).
   - `extensions/rig.ts`: if the engine is OpenAI-compatible but not oMLX or Ollama, add a probe and a catalog fetch. If it is Ollama, nothing changes in the extension.
   - `omlx-settings.mjs` and `OMLX_*` settings are Mac only. Do not seed them on Linux.
4. Verify: `rig start` and `rig status` clean, `pi --list-models` lists the model, and one real chat turn replies.
5. Update `README.md` (profiles table, Pi detection order) and `AGENTS.md` (Current state and the `xps-32` table row). Commit and push.

## Notes for whoever picks this up

- Do not reintroduce a proxy for usage or for the admin UI. oMLX already tracks usage, and the admin UI works directly on the bind address.
- Keep `PROFILE` detection identical in `rig`, `install.sh`, and `preload.sh` if you touch any of them.
- The `rig` script is POSIX `/bin/sh`, not bash. `sh -n rig preload.sh install.sh` must pass.
- `~/.rig/rig.env` holds secrets. Never commit it or `OMLX_API_KEY`.
- SentinelOne rules still apply on macs: no launchd, cron, or login items. `rig` uses `nohup` and pidfiles only.
- Subagents on the M5 use the local Glimmer model (`omlx/Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX`), not remote models.
