# Local Ollama setup

Ollama server for Pi on this Mac. Both services start and stop by hand. Nothing starts at login.

## Files

- `ollama-ctl` starts, stops, restarts, and reports the two services.
- `usage-proxy.mjs` listens on `127.0.0.1:11435`, forwards to Ollama on `127.0.0.1:11434`, and records token counts to `~/.ollama/usage.jsonl`.
- `usage-report.mjs` buckets that log by hour or day.
- `usage-chart.mjs` draws the same buckets as a terminal bar chart.
- `AGENTS.md` holds the operator rules and the current state of the machine.

## Start and stop

`~/.local/bin/ollama-ctl` is a symlink to `ollama-ctl`, and `~/.local/bin` is on PATH. Run it from any directory.

```
ollama-ctl start
ollama-ctl stop
ollama-ctl restart
ollama-ctl status
```

`start` runs Ollama with `OLLAMA_FLASH_ATTENTION=1` and `OLLAMA_KV_CACHE_TYPE=q8_0`. It waits for `127.0.0.1:11434` to answer, starts the proxy, and runs `~/.ollama/preload.sh` in the background so every model in `MODELS` stays resident. `stop` stops the proxy first, then Ollama. `status` prints one line per service and the count of loaded models.

`start` and `stop` are idempotent. A service that is already running is left alone; a service that is not running reports `not running`. Both return status 0.

The pidfiles are `~/.ollama/ollama.pid` and `~/.ollama/usage-proxy.pid`. Logs go to `~/.ollama/ollama.log`, `~/.ollama/usage-proxy.log`, and `~/.ollama/preload.log`.

Example status output:

```
ollama       running  pid 29573  http://127.0.0.1:11434   models 1
usage-proxy  running  pid 29733  http://127.0.0.1:11435
```

## How a turn flows

```
Pi session
    |
    v
extensions/ollama.ts
    | probes 127.0.0.1:11435, uses it when it answers
    | /api/tags, /api/ps, /api/show build the model list
    v
usage-proxy.mjs :11435  -- forward -->  Ollama :11434  -->  model runner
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

Context length comes from `/api/ps` for a loaded model, then from `/api/show` capped at the 262144 top tier. Glimmer is trained for 1048576, but the runner uses 262144 and Ollama truncates prompts above that.
