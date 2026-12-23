#!/bin/sh
# Load the models listed in MODELS into memory and keep them there.
# Safe to run any number of times. A loaded model just refreshes its expiry.
set -eu

# Read OLLAMA_CONTEXT_LENGTH from ~/.ollama/ollama.env when it is not already
# set in the environment, so a shell value wins over the persisted one.
ENV_FILE="$HOME/.ollama/ollama.env"
if [ -z "${OLLAMA_CONTEXT_LENGTH:-}" ] && [ -f "$ENV_FILE" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in
      ''|'#'*) continue ;;
    esac
    case $line in
      OLLAMA_CONTEXT_LENGTH=*) OLLAMA_CONTEXT_LENGTH=${line#*=} ;;
    esac
  done < "$ENV_FILE"
fi

HOST="${OLLAMA_HOST:-http://127.0.0.1:11434}"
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
