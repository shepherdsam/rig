#!/bin/sh
# Load the models listed in MODELS (ollama) or MODELS_OMLX (omlx) into memory
# and keep them there. Safe to run any number of times. A loaded model just
# refreshes its expiry. ENGINE comes from the environment or ~/.rig/rig.env.
set -eu

# Read ENGINE, OLLAMA_CONTEXT_LENGTH, OMLX_PORT, OMLX_API_KEY, PROFILE and
# MODELS_OMLX from ~/.rig/rig.env when they are not already set in the
# environment, so a shell value wins over the persisted one. Quote and
# `export` handling matches rig's load_env_file. PROFILE and MODELS_OMLX are
# read only when unset (+x test), so a set-but-empty MODELS_OMLX="" stays empty.
ENV_FILE="$HOME/.rig/rig.env"
if [ -f "$ENV_FILE" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in
      ''|'#'*) continue ;;
    esac
    case $line in
      export\ *) line=${line#export } ;;
    esac
    key=${line%%=*}
    [ "$key" != "$line" ] || continue
    val=${line#*=}
    case $val in
      \"*\") val=${val#\"}; val=${val%\"} ;;
      \'*\') val=${val#\'}; val=${val%\'} ;;
    esac
    case $key in
      ENGINE) [ -n "${ENGINE:-}" ] || ENGINE=$val ;;
      OLLAMA_CONTEXT_LENGTH) [ -n "${OLLAMA_CONTEXT_LENGTH:-}" ] || OLLAMA_CONTEXT_LENGTH=$val ;;
      OMLX_PORT) [ -n "${OMLX_PORT:-}" ] || OMLX_PORT=$val ;;
      OMLX_API_KEY) [ -n "${OMLX_API_KEY:-}" ] || OMLX_API_KEY=$val ;;
      PROFILE) [ -z "${PROFILE+x}" ] && PROFILE=$val ;;
      MODELS_OMLX) [ -z "${MODELS_OMLX+x}" ] && MODELS_OMLX=$val ;;
    esac
  done < "$ENV_FILE"
fi

ENGINE="${ENGINE:-ollama}"

case "$ENGINE" in
  ollama) ;;
  omlx) ;;
  *) echo "preload: invalid ENGINE '$ENGINE' (expected ollama or omlx)" >&2; exit 2 ;;
esac

if [ "$ENGINE" = "omlx" ]; then
  HOST="http://127.0.0.1:${OMLX_PORT:-8000}"
  # Empty MODELS_OMLX means "load nothing here": pinned models already auto-load
  # from ~/.omlx/settings.json. Only an unset value gets a profile default.
  # m5-128 loads the Glimmer Q4 build and m2-32 loads Ora-2.5bpw;
  # every other profile loads nothing here.
  if [ -z "${MODELS_OMLX+x}" ]; then
    case "${PROFILE:-unknown}" in
      m5-128) MODELS_OMLX="Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX" ;;
      m2-32) MODELS_OMLX="Muse-Glimmer-1.5-30B-Ora-2.5bpw" ;;
      *) MODELS_OMLX="" ;;
    esac
  fi

  i=0
  while :; do
    # 200 is healthy. 503 means the socket is bound but pinned-model preload is
    # still running; treat it as up.
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$HOST/health" 2>/dev/null || true)
    case $code in
      200|503) break ;;
    esac
    i=$((i + 1))
    if [ "$i" -ge 60 ]; then
      echo "omlx not reachable at $HOST" >&2
      exit 1
    fi
    sleep 1
  done

  if [ -z "$MODELS_OMLX" ]; then
    echo "omlx: MODELS_OMLX is empty; pinned models auto-load from ~/.omlx/settings.json"
    exit 0
  fi

  for model in $MODELS_OMLX; do
    # The load endpoint needs the main API key whenever oMLX has one set.
    # The load call blocks until the model is resident. No num_ctx concept.
    if [ -n "${OMLX_API_KEY:-}" ]; then
      curl -fsS -X POST "$HOST/v1/models/$model/load" \
        -H "Authorization: Bearer $OMLX_API_KEY" \
        -H 'Content-Type: application/json' \
        -d '{}'
    else
      curl -fsS -X POST "$HOST/v1/models/$model/load" \
        -H 'Content-Type: application/json' \
        -d '{}'
    fi
    echo
  done
  exit 0
fi

HOST="${OLLAMA_HOST:-http://127.0.0.1:11434}"
# Edited here only. rig.env does not set this list.
MODELS="muse-glimmer-1.5:30b-nvfp4"

i=0
while ! curl -fsso /dev/null "$HOST/api/version"; do
  i=$((i + 1))
  if [ "$i" -ge 60 ]; then
    echo "ollama not reachable at $HOST" >&2
    exit 1
  fi
  sleep 1
done

for model in $MODELS; do
  # With OLLAMA_CONTEXT_LENGTH set, preload at that window. Without it, omit
  # num_ctx so the model loads at the server default instead of being
  # reloaded later when a request asks for a different window.
  if [ -n "${OLLAMA_CONTEXT_LENGTH:-}" ]; then
    payload=$(printf '{"model":"%s","keep_alive":-1,"stream":false,"options":{"num_ctx":%s}}' "$model" "$OLLAMA_CONTEXT_LENGTH")
  else
    payload=$(printf '{"model":"%s","keep_alive":-1,"stream":false}' "$model")
  fi
  curl -fsS "$HOST/api/generate" \
    -H 'Content-Type: application/json' \
    -d "$payload"
  echo
done
