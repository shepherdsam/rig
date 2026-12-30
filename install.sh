#!/bin/sh
# One-time setup for the local model stack.
# Idempotent: safe to rerun after a crash or on an existing install.
# Never touches launchd, cron, login items, or the macOS firewall.
set -eu

# PROFILE comes from the shell, else the existing rig.env, else detection
# (Darwin arm64 with >= 96 GiB -> m5-128, less -> m2-32; Linux with
# 16-48 GiB -> xps-32). ENGINE comes from the shell, else the existing
# rig.env, else the profile default (omlx for m5-128 and m2-32, none for
# xps-32). The running stack reads the same file, so a converged rerun
# targets the same profile and engine. `set -u` needs the expansion; `:-`
# keeps a shell value.
PROFILE="${PROFILE:-}"
ENGINE="${ENGINE:-}"

DEFAULT_MODEL="muse-glimmer-1.5:30b-nvfp4"
RIG_DIR="$HOME/.rig"
ENV_FILE="$RIG_DIR/rig.env"
PRELOAD_SRC=""
PRELOAD_DST="$RIG_DIR/preload.sh"
ZSHRC="$HOME/.zshrc"

SELF=$0
while [ -L "$SELF" ]; do
  link=$(readlink "$SELF")
  case $link in
    /*) SELF=$link ;;
    *) SELF=$(dirname -- "$SELF")/$link ;;
  esac
done
REPO_DIR=$(CDPATH= cd -- "$(dirname -- "$SELF")" && pwd)
PRELOAD_SRC="$REPO_DIR/preload.sh"
CTL="$HOME/.local/bin/rig"

warn() {
  echo "warning: $*" >&2
}

die() {
  echo "error: $*" >&2
  exit 1
}

preflight() {
  os=$(uname -s)
  arch=$(uname -m)
  case "$PROFILE" in
    m5-128|m2-32)
      [ "$os" = "Darwin" ] || die "profile $PROFILE requires macOS (found $os)"
      [ "$arch" = "arm64" ] || die "profile $PROFILE requires Apple Silicon (arm64) (found $arch)"
      if [ "$ENGINE" = "omlx" ]; then
        major=$(sw_vers -productVersion | cut -d. -f1)
        if ! awk -v m="$major" 'BEGIN { exit !(m >= 15) }'; then
          die "oMLX requires macOS 15+ (found $major)"
        fi
      fi
      ;;
    xps-32)
      [ "$os" = "Linux" ] || die "profile xps-32 requires Linux (found $os)"
      case "$arch" in
        x86_64|aarch64) ;;
        *) die "profile xps-32 requires x86_64 or aarch64 (found $arch)" ;;
      esac
      if [ "$ENGINE" = "omlx" ]; then
        die "oMLX requires macOS; profile xps-32 does not support ENGINE=omlx"
      fi
      ;;
    *) die "unknown PROFILE '$PROFILE' (expected m5-128, m2-32, or xps-32)" ;;
  esac

  if [ "$ENGINE" = "ollama" ]; then
    avail_kb=$(df -k "$HOME" | awk 'NR == 2 { print $4 }')
    if ! awk -v a="$avail_kb" 'BEGIN { exit !(a >= 30 * 1024 * 1024) }'; then
      warn "less than 30 GiB free on $HOME; the default model needs about 19 GB"
    fi
  fi
}

install_tools() {
  if [ "$PROFILE" = "xps-32" ]; then
    if ! command -v node >/dev/null 2>&1; then
      die "node is required for the xps-32 profile; install Node.js 20 or newer (https://nodejs.org/ or your distro package manager), then rerun ./install.sh"
    fi
    return 0
  fi

  if ! command -v brew >/dev/null 2>&1; then
    if [ -x /opt/homebrew/bin/brew ]; then
      eval "$(/opt/homebrew/bin/brew shellenv)"
    else
      echo "Homebrew not found, installing it with the official installer..."
      if ! /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"; then
        echo "error: Homebrew install failed. Install it manually, then rerun ./install.sh:" >&2
        echo '  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"' >&2
        exit 1
      fi
      eval "$(/opt/homebrew/bin/brew shellenv)"
    fi
  fi

  for tool in git node; do
    if ! command -v "$tool" >/dev/null 2>&1; then
      echo "installing $tool via brew..."
      if ! brew install "$tool"; then
        die "failed to install $tool with brew"
      fi
    fi
  done

  if [ "$ENGINE" = "ollama" ]; then
    if ! command -v ollama >/dev/null 2>&1; then
      echo "installing ollama via brew..."
      if ! brew install ollama; then
        die "failed to install ollama with brew"
      fi
    fi
    return 0
  fi

  if [ "$ENGINE" != "omlx" ]; then
    return 0
  fi

  # oMLX: tap, then install. Without --with-custom-kernel the formula asks an
  # interactive question, so feed `y` on stdin.
  if ! brew tap 2>/dev/null | grep -Fxq 'jundot/omlx'; then
    brew tap jundot/omlx https://github.com/jundot/omlx
  fi
  # Homebrew refuses formulae from untrusted third-party taps.
  if brew trust --help >/dev/null 2>&1; then
    brew trust jundot/omlx || die "failed to trust tap jundot/omlx"
  fi
  if ! command -v omlx >/dev/null 2>&1 && [ ! -x /opt/homebrew/opt/omlx/bin/omlx ]; then
    if [ "${OMLX_WITH_CUSTOM_KERNEL:-}" = "1" ]; then
      echo "installing omlx via brew (with custom kernels; needs full Xcode)..."
      if ! brew install --with-custom-kernel jundot/omlx/omlx; then
        die "failed to install omlx with brew"
      fi
    else
      echo "installing omlx via brew..."
      if ! printf 'y\n' | brew install jundot/omlx/omlx; then
        die "failed to install omlx with brew"
      fi
    fi
  fi
}

update_repo() {
  if [ ! -d "$REPO_DIR/.git" ]; then
    echo "note: $REPO_DIR is not a git checkout; skipping update"
    return 0
  fi
  if [ -n "$(git -C "$REPO_DIR" status --porcelain 2>/dev/null)" ]; then
    warn "$REPO_DIR has uncommitted changes; skipping git pull"
    return 0
  fi
  if ! git -C "$REPO_DIR" pull --ff-only; then
    warn "git pull --ff-only failed; continuing with the local copy"
  fi
}

link_ctl() {
  mkdir -p "$HOME/.local/bin"
  target="$REPO_DIR/rig"
  if [ -L "$CTL" ]; then
    current=$(readlink "$CTL")
    if [ "$current" = "$target" ]; then
      echo "$CTL already links to $target"
    else
      rm -f "$CTL"
      ln -s "$target" "$CTL"
      echo "relinked $CTL -> $target"
    fi
  elif [ -e "$CTL" ]; then
    warn "$CTL exists and is not a symlink; leaving it alone. Remove it and rerun to link $target"
  else
    ln -s "$target" "$CTL"
    echo "linked $CTL -> $target"
  fi
}

ensure_path_line() {
  path_line='export PATH="$HOME/.local/bin:$PATH"'
  touch "$ZSHRC"
  if grep -Fxq "$path_line" "$ZSHRC"; then
    echo "$ZSHRC already has the ~/.local/bin PATH line"
  else
    printf '\n%s\n' "$path_line" >> "$ZSHRC"
    echo "added ~/.local/bin PATH line to $ZSHRC"
  fi
}

# Print the value of KEY in an env file, or empty if absent.
env_value() {
  awk -v key="$2" '
    BEGIN { re = "^[[:space:]]*(export[[:space:]]+)?" key "[[:space:]]*=" }
    $0 ~ re {
      v = $0
      sub(/^[^=]*=[[:space:]]*/, "", v)
      sub(/[[:space:]]*$/, "", v)
      if (v ~ /^".*"$/) v = substr(v, 2, length(v) - 2)
      last = v
    }
    END { print last }
  ' "$1"
}

detect_profile() {
  os=$(uname -s)
  arch=$(uname -m)
  if [ "$os" = "Darwin" ] && [ "$arch" = "arm64" ]; then
    mem_bytes=$(sysctl -n hw.memsize 2>/dev/null || echo 0)
    case $mem_bytes in
      ''|*[!0-9]*) mem_bytes=0 ;;
    esac
    if [ $((mem_bytes / 1073741824)) -ge 96 ]; then
      printf '%s\n' m5-128
    else
      printf '%s\n' m2-32
    fi
    return 0
  fi
  if [ "$os" = "Linux" ]; then
    mem_kb=$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo 2>/dev/null || echo 0)
    case $mem_kb in
      ''|*[!0-9]*) mem_kb=0 ;;
    esac
    # 16 GiB = 16777216 KiB, 48 GiB = 50331648 KiB (same bounds as rig).
    if [ "$mem_kb" -ge 16777216 ] && [ "$mem_kb" -le 50331648 ]; then
      printf '%s\n' xps-32
      return 0
    fi
  fi
  printf '%s\n' unknown
}

resolve_profile() {
  if [ -z "$PROFILE" ] && [ -f "$ENV_FILE" ]; then
    PROFILE=$(env_value "$ENV_FILE" PROFILE)
  fi
  if [ -z "$PROFILE" ]; then
    PROFILE=$(detect_profile)
  fi
  case "$PROFILE" in
    m5-128|m2-32|xps-32) ;;
    *) die "unknown PROFILE '$PROFILE' (expected m5-128, m2-32, or xps-32)" ;;
  esac
  export PROFILE
}

resolve_engine() {
  if [ -z "$ENGINE" ] && [ -f "$ENV_FILE" ]; then
    ENGINE=$(env_value "$ENV_FILE" ENGINE)
  fi
  if [ -z "$ENGINE" ]; then
    case "$PROFILE" in
      m5-128|m2-32) ENGINE=omlx ;;
      xps-32) ENGINE="" ;;
    esac
  fi
  case "$ENGINE" in
    ''|ollama|omlx) ;;
    *) die "invalid ENGINE '$ENGINE' (expected ollama or omlx)" ;;
  esac
  # Exported so `rig` below sees the same engine without rereading the file.
  export ENGINE
}

has_env_key() {
  awk -v key="$2" '
    BEGIN { re = "^[[:space:]]*(export[[:space:]]+)?" key "[[:space:]]*=" }
    $0 ~ re { found = 1 }
    END { exit !found }
  ' "$1"
}

# Replace KEY's value in the env file, or append the line when KEY is absent.
set_env_key() {
  file=$1
  key=$2
  value=$3
  if ! has_env_key "$file" "$key"; then
    if [ -s "$file" ] && [ -n "$(tail -c 1 "$file")" ]; then
      printf '\n' >> "$file"
    fi
    printf '%s=%s\n' "$key" "$value" >> "$file"
    return 0
  fi
  tmp="$file.tmp.$$"
  awk -v key="$key" -v value="$value" '
    BEGIN { re = "^[[:space:]]*(export[[:space:]]+)?" key "[[:space:]]*=" }
    $0 ~ re {
      if (!done) { print key "=" value; done = 1 }
      next
    }
    { print }
    END { if (!done) print key "=" value }
  ' "$file" > "$tmp"
  mv "$tmp" "$file"
}

configure_env_file() {
  mkdir -p "$RIG_DIR"
  if [ ! -f "$ENV_FILE" ]; then
    : > "$ENV_FILE"
    echo "created $ENV_FILE"
  fi

  # PROFILE and ENGINE always converge to the resolved values. A shell
  # PROFILE=... or ENGINE=omlx must not leave a stale value behind, or the
  # next `rig start` would use the old profile or engine.
  if [ "$(env_value "$ENV_FILE" PROFILE)" = "$PROFILE" ]; then
    echo "$ENV_FILE already sets PROFILE=$PROFILE"
  else
    set_env_key "$ENV_FILE" PROFILE "$PROFILE"
    echo "updated $ENV_FILE (PROFILE=$PROFILE)"
  fi
  if [ -n "$ENGINE" ]; then
    if [ "$(env_value "$ENV_FILE" ENGINE)" = "$ENGINE" ]; then
      echo "$ENV_FILE already sets ENGINE=$ENGINE"
    else
      set_env_key "$ENV_FILE" ENGINE "$ENGINE"
      echo "updated $ENV_FILE (ENGINE=$ENGINE)"
    fi
  fi

  # Engine-specific defaults, added only when absent so reruns preserve edits.
  if [ "$ENGINE" = "omlx" ]; then
    if ! has_env_key "$ENV_FILE" OMLX_PORT; then
      set_env_key "$ENV_FILE" OMLX_PORT 8000
      echo "updated $ENV_FILE (added OMLX_PORT=8000)"
    fi
    if ! has_env_key "$ENV_FILE" OMLX_API_KEY; then
      set_env_key "$ENV_FILE" OMLX_API_KEY "$(openssl rand -hex 24)"
      echo "updated $ENV_FILE (added OMLX_API_KEY)"
    fi
    case "$PROFILE" in
      m5-128|m2-32)
        if ! has_env_key "$ENV_FILE" MODELS_OMLX; then
          case "$PROFILE" in
            m5-128) model="Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX" ;;
            m2-32) model="Muse-Glimmer-1.5-30B-Ora-2.5bpw" ;;
          esac
          set_env_key "$ENV_FILE" MODELS_OMLX "$model"
          echo "updated $ENV_FILE (added MODELS_OMLX=$model)"
        fi
        ;;
    esac
  elif [ "$ENGINE" = "ollama" ]; then
    seed_pairs="OLLAMA_CONTEXT_LENGTH=131072 OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0"
    for pair in $seed_pairs; do
      key=${pair%%=*}
      if ! has_env_key "$ENV_FILE" "$key"; then
        set_env_key "$ENV_FILE" "$key" "${pair#*=}"
        echo "updated $ENV_FILE (added $pair)"
      fi
    done
  fi
  chmod 600 "$ENV_FILE"
}

# True when the installed preload.sh matches any committed template version,
# i.e. the user never edited it and only the repo moved on.
preload_is_old_template() {
  [ -d "$REPO_DIR/.git" ] || return 1
  for rev in $(git -C "$REPO_DIR" log -n 50 --format=%H -- preload.sh 2>/dev/null); do
    if git -C "$REPO_DIR" show "$rev:preload.sh" 2>/dev/null | cmp -s - "$PRELOAD_DST"; then
      return 0
    fi
  done
  return 1
}

install_preload() {
  mkdir -p "$RIG_DIR"
  if [ ! -f "$PRELOAD_DST" ]; then
    cp "$PRELOAD_SRC" "$PRELOAD_DST"
    chmod +x "$PRELOAD_DST"
    echo "installed $PRELOAD_DST"
  elif cmp -s "$PRELOAD_SRC" "$PRELOAD_DST"; then
    echo "$PRELOAD_DST is up to date"
  elif preload_is_old_template; then
    cp "$PRELOAD_SRC" "$PRELOAD_DST"
    chmod +x "$PRELOAD_DST"
    echo "updated $PRELOAD_DST to the current template"
  else
    warn "$PRELOAD_DST differs from $PRELOAD_SRC; leaving your customized copy alone"
  fi
}

# Register this repo as a local pi package so Pi discovers extensions/rig.ts
# through package.json (pi.extensions), instead of a bare extensions entry.
register_pi_package() {
  settings="$HOME/.pi/agent/settings.json"
  if [ ! -f "$settings" ]; then
    echo "Pi settings not found. Install the package with: pi install $REPO_DIR"
    return 0
  fi
  node - "$settings" "$REPO_DIR" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const [settingsPath, pkgPath] = process.argv.slice(2);
const abs = path.resolve(pkgPath);

let raw;
try {
  raw = fs.readFileSync(settingsPath, "utf8");
} catch (err) {
  console.error(`error: cannot read ${settingsPath}: ${err.message}`);
  process.exit(1);
}
let settings;
try {
  settings = JSON.parse(raw);
} catch (err) {
  console.error(`error: ${settingsPath} is not valid JSON: ${err.message}`);
  console.error(`Install the package by hand with: pi install ${abs}`);
  process.exit(1);
}
if (settings === null || typeof settings !== "object" || Array.isArray(settings)) {
  console.error(`error: ${settingsPath} does not contain a JSON object`);
  process.exit(1);
}
if (settings.packages === undefined) {
  settings.packages = [];
}
if (!Array.isArray(settings.packages)) {
  console.error(`error: ${settingsPath} has a non-array "packages" key`);
  process.exit(1);
}
// Drop the pre-package bare extension entry, or Pi loads the extension twice.
if (Array.isArray(settings.extensions)) {
  const extAbs = path.join(abs, "extensions", "rig.ts");
  settings.extensions = settings.extensions.filter(
    (entry) => !(typeof entry === "string" && path.resolve(entry) === extAbs),
  );
  if (settings.extensions.length === 0) delete settings.extensions;
}
const present = settings.packages.some(
  (entry) =>
    (typeof entry === "string" && path.resolve(entry) === abs) ||
    (entry && typeof entry === "object" && typeof entry.source === "string" && path.resolve(entry.source) === abs),
);
if (present) {
  console.log(`Pi settings already include the ${abs} package`);
  process.exit(0);
}
settings.packages.push(abs);
const stat = fs.statSync(settingsPath);
const tmp = `${settingsPath}.tmp`;
fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", { mode: stat.mode });
fs.renameSync(tmp, settingsPath);
console.log(`added ${abs} to ${settingsPath} packages`);
NODE
}

resolve_ollama() {
  if [ -x /opt/homebrew/opt/ollama/bin/ollama ]; then
    printf '%s\n' /opt/homebrew/opt/ollama/bin/ollama
  else
    command -v ollama
  fi
}

resolve_node() {
  n=$(command -v node 2>/dev/null || true)
  if [ -z "$n" ] && [ -x /opt/homebrew/bin/node ]; then
    n=/opt/homebrew/bin/node
  fi
  if [ -z "$n" ]; then
    n=$(ls -1d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)
  fi
  printf '%s\n' "$n"
}

ollama_ready() {
  curl -fsS --max-time 2 http://127.0.0.1:11434/api/version >/dev/null 2>&1
}

model_installed() {
  "$OLLAMA_BIN" list 2>/dev/null | awk 'NR > 1 { print $1 }' | grep -Fxq "$DEFAULT_MODEL"
}

wait_for_model() {
  i=0
  while [ "$i" -lt 600 ]; do
    if curl -fsS --max-time 5 http://127.0.0.1:11434/api/ps 2>/dev/null | grep -Fq "\"$DEFAULT_MODEL\""; then
      return 0
    fi
    i=$((i + 1))
    sleep 1
  done
  return 1
}

print_ready_summary() {
  echo
  echo "$1 stack is ready."
  echo "Local $1: http://127.0.0.1:$2 (loopback only)"
  if [ "$1" = "oMLX" ]; then
    echo "Admin UI:  http://127.0.0.1:$2/admin (login with OMLX_API_KEY in ~/.rig/rig.env)"
  fi
  echo
  echo "Commands:"
  echo "  rig start"
  echo "  rig stop"
  echo "  rig restart"
  echo "  rig status"
  echo
  echo "Next: run 'rig status' to see service state."
}

run_omlx_install() {
  omlx_port="${OMLX_PORT:-$(env_value "$ENV_FILE" OMLX_PORT)}"
  [ -n "$omlx_port" ] || omlx_port=8000
  omlx_api_key="${OMLX_API_KEY:-$(env_value "$ENV_FILE" OMLX_API_KEY)}"
  "$CTL" start
  auth_header=""
  [ -n "$omlx_api_key" ] && auth_header="Authorization: Bearer $omlx_api_key"
  models_json=""
  i=0
  while [ "$i" -lt 60 ]; do
    if [ -n "$auth_header" ]; then
      models_json=$(curl -fsS --max-time 5 -H "$auth_header" "http://127.0.0.1:$omlx_port/v1/models" 2>/dev/null) || models_json=""
    else
      models_json=$(curl -fsS --max-time 5 "http://127.0.0.1:$omlx_port/v1/models" 2>/dev/null) || models_json=""
    fi
    [ -n "$models_json" ] && break
    i=$((i + 1))
    sleep 1
  done
  if [ -z "$models_json" ]; then
    echo "error: oMLX /v1/models did not answer within 60s" >&2
    if [ -f "$RIG_DIR/omlx.log" ]; then
      tail -n 20 "$RIG_DIR/omlx.log" >&2
    fi
    exit 1
  fi
  # First chat model. /v1/models marks DFlash drafters and other helpers as
  # llm, so /v1/models/status is needed to skip is_helper entries. There is no
  # pull: models are directories under ~/.omlx/models, added via the admin UI.
  first_model=$(printf '%s' "$models_json" | OMLX_TEST_PORT="$omlx_port" OMLX_TEST_KEY="$omlx_api_key" node -e '
let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", async () => {
  try {
    const port = process.env.OMLX_TEST_PORT;
    const key = process.env.OMLX_TEST_KEY;
    const headers = key ? { authorization: `Bearer ${key}` } : undefined;
    const status = await fetch(`http://127.0.0.1:${port}/v1/models/status`, { headers }).then((r) => r.json());
    const helpers = new Set((status.models ?? []).filter((m) => m.is_helper || m.is_hidden).map((m) => m.id));
    const data = JSON.parse(input)?.data ?? [];
    const first = data.find(
      (m) => (m?.model_type == null || m.model_type === "llm" || m.model_type === "vlm") && !helpers.has(m.id),
    );
    if (first?.id) process.stdout.write(first.id);
  } catch (err) {
    console.error("omlx: /v1/models/status failed: " + err.message);
  }
});
' )
  if [ -z "$first_model" ]; then
    warn "no llm/vlm models in ~/.omlx/models yet"
    if [ "$PROFILE" = "m2-32" ]; then
      echo "Recommended (Ora GGUF, 8.9 GB, 256000 context, no DFlash drafter):"
      echo "  uvx --from huggingface_hub hf download oracomputing/Muse-Glimmer-1.5-30B-Ora-GGUF \\"
      echo "    --local-dir ~/.omlx/models/oracomputing/Muse-Glimmer-1.5-30B-Ora-GGUF"
      echo "Then rerun ./install.sh or rig restart."
    else
      echo "Recommended (uncensored, ships omlx-settings.json that enables DFlash2):"
      echo "  uvx --from huggingface_hub hf download jongstra/Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX \\"
      echo "    --local-dir ~/.omlx/models/Muse-Glimmer-1.5-30B-Uncensored-QAD-Q4-MLX"
      echo "  uvx --from huggingface_hub hf download kaisers/Muse-Glimmer-1.5-30B-DFlash2-MLX-4bit \\"
      echo "    --local-dir ~/.omlx/models/Muse-Glimmer-1.5-30B-DFlash2-MLX-4bit"
      echo "Then rerun ./install.sh or rig restart."
    fi
  else
    chat_url="http://127.0.0.1:$omlx_port/v1/chat/completions"
    echo "testing chat through $chat_url ($first_model) ..."
    payload=$(printf '{"model":"%s","messages":[{"role":"user","content":"Reply with the single word: ready"}],"stream":false}' "$first_model")
    if [ -n "$omlx_api_key" ]; then
      if ! reply=$(curl -fsS --max-time 180 "$chat_url" -H 'Content-Type: application/json' -H "Authorization: Bearer $omlx_api_key" -d "$payload"); then
        die "chat request to $chat_url failed"
      fi
    elif ! reply=$(curl -fsS --max-time 180 "$chat_url" -H 'Content-Type: application/json' -d "$payload"); then
      die "chat request to $chat_url failed"
    fi
    if ! content=$(printf '%s' "$reply" | node -e '
let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  try {
    const content = JSON.parse(input)?.choices?.[0]?.message?.content;
    if (typeof content === "string" && content.trim()) process.stdout.write(content.trim());
    else process.exit(1);
  } catch { process.exit(1); }
});
'); then
      die "chat response from $chat_url had no message content"
    fi
    echo "model reply: $content"
  fi
  print_ready_summary "oMLX" "$omlx_port"
}

main() {
  resolve_profile
  resolve_engine
  preflight
  install_tools
  update_repo

  link_ctl
  if [ "$(uname -s)" = "Darwin" ]; then
    ensure_path_line
  fi
  configure_env_file
  install_preload
  register_pi_package

  if [ "$PROFILE" = "xps-32" ]; then
    echo
    echo "xps-32 profile detected; engine is TBD (llama/ollama) for this profile."
    echo "rig linked at $CTL; no engine started."
    echo "Run 'rig status' to see the profile."
    exit 0
  fi

  node_bin=$(resolve_node)
  [ -n "$node_bin" ] || die "node binary not found"

  if [ "$ENGINE" = "omlx" ]; then
    run_omlx_install
    return 0
  fi

  # Resolved after the oMLX branch: a machine that never installed Ollama must
  # not fail here, because `set -e` aborts on the failed substitution.
  OLLAMA_BIN=$(resolve_ollama) || die "ollama binary not found"

  # The Ollama CLI needs a running server for list and pull.
  if ! ollama_ready; then
    "$CTL" start
  fi

  if model_installed; then
    echo "model $DEFAULT_MODEL already installed"
  else
    echo "pulling $DEFAULT_MODEL (resumable if interrupted)..."
    if ! "$OLLAMA_BIN" pull "$DEFAULT_MODEL"; then
      die "failed to pull $DEFAULT_MODEL"
    fi
  fi

  # Start the stack and launch preload.sh so the model stays resident.
  "$CTL" start

  if ! wait_for_model; then
    echo "error: $DEFAULT_MODEL did not load into memory within 600s" >&2
    if [ -f "$RIG_DIR/preload.log" ]; then
      tail -n 20 "$RIG_DIR/preload.log" >&2
    fi
    exit 1
  fi

  chat_url="http://127.0.0.1:11434/api/chat"
  echo "testing chat through $chat_url ..."
  payload=$(printf '{"model":"%s","messages":[{"role":"user","content":"Reply with the single word: ready"}],"stream":false}' "$DEFAULT_MODEL")
  if ! reply=$(curl -fsS --max-time 180 "$chat_url" -H 'Content-Type: application/json' -d "$payload"); then
    die "chat request to $chat_url failed"
  fi
  if ! content=$(printf '%s' "$reply" | node -e '
let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  try {
    const data = JSON.parse(input);
    const content = data?.message?.content;
    if (typeof content === "string" && content.trim()) {
      process.stdout.write(content.trim());
    } else {
      process.exit(1);
    }
  } catch {
    process.exit(1);
  }
});
'); then
    die "chat response from $chat_url had no message content"
  fi
  echo "model reply: $content"

  print_ready_summary "Ollama" "11434"
}

main "$@"
