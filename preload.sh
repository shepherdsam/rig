#!/bin/sh
# Load the models listed in MODELS into memory and keep them there.
# Safe to run any number of times. A loaded model just refreshes its expiry.
set -eu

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
  curl -fsS "$HOST/api/generate" \
    -H 'Content-Type: application/json' \
    -d "{\"model\":\"$model\",\"keep_alive\":-1,\"stream\":false}"
  echo
done
