#!/usr/bin/env bash
# Unified Haive dev-stack control. One entry point for the whole lifecycle
# (up/down/restart/logs/status/rebuild/reset) so nobody has to remember the
# compose -f overrides, the node_modules volume-recreation ritual, or the GPU
# layering. Run `scripts/dev.sh help` (or `pnpm docker help`) for the command list.
set -euo pipefail
cd "$(dirname "$0")/.."

# --- compose wrapper ---------------------------------------------------------
# Always layer base + dev override. Add a GPU override when hardware is usable:
#   1. NVIDIA dGPU  — requires nvidia-smi + nvidia container runtime
#   2. Vulkan iGPU  — Intel Iris Xe / Arc or AMD with /dev/dri render nodes
#   3. CPU fallback — no extra file, Ollama runs on CPU
# A failed nvidia device reservation hard-errors the service, so compose cannot
# gate NVIDIA on its own. Vulkan is safe to layer unconditionally when render
# nodes exist — Ollama simply falls back to CPU if Vulkan init fails at runtime.
#
# Set HAIVE_GPU=cpu to take the CPU path deliberately on a GPU host (skips both
# probes and the guard below).

say() { echo "[dev] $*"; }

# Does the daemon expose the `nvidia` runtime? Asks the documented --format
# template for the runtime NAMES and matches one exactly. The previous check
# grepped `docker info`'s human-readable banner for `runtimes:.*nvidia`; that
# banner is display copy whose layout is not a contract, and a reworded or
# re-ordered line would read as "no GPU" while everything still worked.
#
# Retried because this is not only a capability question: `docker info` talks to
# a daemon that is usually busy starting ~10 containers when dev.sh runs, and one
# slow call used to be indistinguishable from "no nvidia runtime" (observed
# 2026-07-27, and again 2026-08-10 where a rebuild booted ollama with
# HostConfig.Runtime=runc while nvidia-smi and the runtime list both passed
# moments later).
has_nvidia_runtime() {
  local i
  for i in 1 2 3; do
    if docker info --format '{{range $k, $v := .Runtimes}}{{println $k}}{{end}}' 2>/dev/null |
      grep -qx nvidia; then
      return 0
    fi
    if [ "$i" -lt 3 ]; then sleep 1; fi
  done
  return 1
}

FILES=(-f docker-compose.yml -f docker-compose.dev.yml)
GPU_MODE="CPU"
GPU_DEGRADED=0
if [ "${HAIVE_GPU:-auto}" = "cpu" ]; then
  GPU_MODE="CPU-forced"
elif command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L >/dev/null 2>&1; then
  # A card IS present. From here CPU must never be a SILENT outcome: recreating
  # ollama without the GPU override looks identical to a healthy boot and only
  # surfaces later as very slow embeddings. Record the degrade; gpu_guard turns
  # it into a hard stop for the commands that can actually recreate ollama.
  if has_nvidia_runtime; then
    FILES+=(-f docker-compose.gpu.yml)
    GPU_MODE="NVIDIA"
  else
    GPU_DEGRADED=1
  fi
elif [ -e /dev/dri/renderD128 ]; then
  FILES+=(-f docker-compose.vulkan.yml)
  GPU_MODE="Vulkan"
fi
# Compose builds through buildx bake, which refuses the npmrc build secret's file outside the
# project (the /dev/null default, a HAIVE_NPMRC elsewhere) unless its file-system check is off.
export BUILDX_BAKE_ENTITLEMENTS_FS=0
dc() { docker compose "${FILES[@]}" "$@"; }

# Read a single-line dotenv value without executing it. Quoted values and inline
# comments are accepted; credentials must be literal (no dotenv interpolation).
env_value() {
  [ -f .env ] || return 0
  awk -v key="$1" '
    $0 ~ "^[[:space:]]*(export[[:space:]]+)?" key "[[:space:]]*=" {
      v=$0; sub(/^[^=]*=[[:space:]]*/, "", v)
      q=substr(v,1,1)
      if (q == "\047" || q == "\042") {
        v=substr(v,2); end=index(v,q); if (end) v=substr(v,1,end-1)
      } else { sub(/^#.*$/, "", v); sub(/[[:space:]]+#.*$/, "", v); sub(/[[:space:]\r]+$/, "", v) }
      value=v
    }
    END { printf "%s", value }
  ' .env
}

# Replace only the value, retaining the line's spacing/comment and all other
# bytes. The generated hex needs no dotenv, URL or SQL escaping.
write_credential() {
  local key="$1" value="$2" file
  file=$(mktemp .env.XXXXXX)
  # The temporary file holds the new secret: never leave it behind untracked.
  CREDENTIAL_TMP="$file"
  trap 'rm -f "$CREDENTIAL_TMP"' EXIT
  CREDENTIAL_VALUE="$value" OLD_PASSWORD="${3:-haive_dev_password}" awk -v key="$key" '
    BEGIN { value=ENVIRON["CREDENTIAL_VALUE"] }
    key == "POSTGRES_PASSWORD" && /^[[:space:]]*(export[[:space:]]+)?DATABASE_URL[[:space:]]*=/ {
      old=":" ENVIRON["OLD_PASSWORD"] "@"; pos=index($0,old)
      if (pos) $0=substr($0,1,pos) value substr($0,pos+length(old)-1)
    }
    $0 ~ "^[[:space:]]*(export[[:space:]]+)?" key "[[:space:]]*=" {
      prefix=$0; sub(/=.*/, "=", prefix)
      suffix=$0; sub(/^[^=]*=[[:space:]]*/, "", suffix)
      q=substr(suffix,1,1)
      if (q == "\047" || q == "\042") {
        suffix=substr(suffix,2); end=index(suffix,q)
        suffix=end ? substr(suffix,end+1) : ""
      } else if (q == "#") { suffix=" " suffix }
      else { sub(/^[^[:space:]]*/, "", suffix) }
      print prefix value suffix; found=1; next
    }
    { print }
    END { if (!found) print key "=" value }
  ' .env > "$file"
  # The file now holds generated secrets; no host user but the owner needs it.
  chmod 600 "$file"
  mv -f "$file" .env
  trap - EXIT
}

# The first character of a key's raw value. Compose reads only a single-quoted
# value literally: elsewhere it expands $VAR and, in double quotes, backslash escapes.
env_quote() {
  awk -v key="$1" '
    $0 ~ "^[[:space:]]*(export[[:space:]]+)?" key "[[:space:]]*=" {
      v=$0; sub(/^[^=]*=[[:space:]]*/, "", v); q=substr(v,1,1)
    }
    END { printf "%s", q }
  ' .env
}

ensure_credentials() {
  local key value old
  # Two commands started together must not each generate a different password:
  # the second waits here, then reads the value the first one wrote.
  exec 9<.
  flock 9
  if [ ! -e .env ]; then (umask 077; : > .env); fi
  for key in POSTGRES_PASSWORD MAILPIT_UI_PASSWORD; do
    value=$(env_value "$key")
    if [ -z "$value" ] || [ "$value" = haive_dev_password ]; then
      old="$value"
      value=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
      [ "${#value}" -eq 48 ] || { say "Credential generation failed; no services started."; return 1; }
      # Password and any legacy URL change in one atomic rename, so interruption
      # cannot leave a new key beside a URL still carrying the public password.
      write_credential "$key" "$value" "$old"
      say "Generated $key; read it in .env. Update host clients with that credential."
    elif [[ "$value" == *[\\\$]* ]] && [ "$(env_quote "$key")" != "'" ]; then
      # dev.sh reads values literally; syncing one compose reads differently would
      # give the role a password no service sends.
      say "$key in .env contains \\ or \$ outside single quotes, which compose reads differently."
      say "Wrap it in single quotes or choose another value; no services were changed."
      return 1
    fi
    # Compose normally gives a shell export precedence over .env. Pin both the
    # ALTER and compose to the persisted value so an old export cannot undo it.
    export "$key=$value"
  done
  flock -u 9
}

sync_credentials() {
  ensure_credentials
  # --wait waits for the compose healthcheck, without starting dependants. Local
  # socket auth is intentionally used: the TCP password can still be the old one.
  dc up -d --wait --wait-timeout 120 --no-deps postgres
  local user db password
  user="${POSTGRES_USER:-$(env_value POSTGRES_USER)}"
  db="${POSTGRES_DB:-$(env_value POSTGRES_DB)}"
  password=$(printf '%s' "$POSTGRES_PASSWORD" | sed "s/\\\\/\\\\\\\\/g; s/'/''/g")
  # Suppress psql errors too: a failing statement can echo its secret literal.
  # format() quotes the authenticated role name, including custom role names.
  if ! printf "SET standard_conforming_strings = on;\nSELECT format('ALTER ROLE %%I PASSWORD %%L', current_user, E'%s') \\gexec\n" "$password" |
    dc exec -T postgres psql -X -v ON_ERROR_STOP=1 -U "${user:-haive}" -d "${db:-haive}" >/dev/null 2>&1; then
    if ! dc stop api worker web db-migrate >/dev/null 2>&1; then
      say "Could not stop database dependants; stop them before recovery."
    fi
    say "Postgres password sync failed; no dependants started and .env retained."
    say "Fix local socket access (POSTGRES_USER/POSTGRES_DB in .env), then re-run this command."
    say "The next up retries the sync before starting dependants; no data is changed."
    return 1
  fi
}

# After a sync, a running app service may still hold the old password. A plain
# up recreates only those whose configuration changed, so a no-op sync leaves
# every container (the worker's live CLIs included) untouched. Stopped services
# read .env when they next start.
reconcile_running() {
  local listed running=()
  # A crash-looping service (restarting) is the one most likely to hold the old password.
  listed=$(dc ps --services --status running --status restarting) || return 1
  mapfile -t running < <(grep -xE 'api|worker|web|mailpit' <<<"$listed" || true)
  if [ "${#running[@]}" -gt 0 ]; then dc up -d --no-deps "${running[@]}"; fi
}

start_services() {
  sync_credentials
  # A selection (`up worker`, `restart worker`) acts on the named services only,
  # then reconciles the other running ones without forcing a recreate.
  if ! dc up -d "$@" || { [ "$#" -gt 0 ] && [ "$*" != --force-recreate ] && ! reconcile_running; }; then
    say "Not every service started; fix the cause and re-run \`pnpm docker up\`, which also finishes any credential sync."
    return 1
  fi
}

gpu_note() {
  case "$GPU_MODE" in
    NVIDIA)     say "NVIDIA GPU detected -> Ollama on GPU (fast embeddings)." ;;
    Vulkan)     say "Vulkan GPU detected (Intel/AMD) -> Ollama on iGPU via Vulkan (moderate speed)." ;;
    CPU-forced) say "HAIVE_GPU=cpu -> GPU probes skipped, Ollama on CPU (embeddings slower)." ;;
    *)          say "No GPU available to Docker -> Ollama on CPU (embeddings slower)." ;;
  esac
}

# Called ONLY by the commands that (re)create containers — up/restart/rebuild/reset.
# down/logs/status/libs/migrate/help never touch ollama, so they stay usable on a
# host whose NVIDIA runtime is broken. Called BEFORE any teardown so a refusal
# cannot leave a service stopped.
gpu_guard() {
  [ "$GPU_DEGRADED" -eq 1 ] || return 0
  say "REFUSING TO START: nvidia-smi sees a GPU, but the docker daemon did not"
  say "list an 'nvidia' runtime across 3 probes."
  say "Booting now would recreate ollama on CPU and look completely normal."
  say "Fix the NVIDIA Container Toolkit (or restart Docker Desktop / WSL), then"
  say "re-run. To accept CPU on purpose: HAIVE_GPU=cpu $0 $*"
  exit 1
}

# Build/cache volumes ONLY. The compose key is `haive_node_modules_*` and the
# project prefix is `haive`, so the real volume names carry the `haive_haive_`
# doubling (verified via `docker volume ls`) — do not "fix" it. Data volumes
# (postgres/redis/repos/…), the user's own ddev-* projects, the pull-through
# registry, and per-task runtimes are deliberately never named here, so rebuild
# and reset physically cannot touch them.
# Compose's order (environment, .env, directory) and name rule: lower-case, [a-z0-9_-] only, no leading _ or -.
PROJECT="${COMPOSE_PROJECT_NAME:-$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' .env 2>/dev/null | tail -n 1 || true)}"
PROJECT="$(printf '%s' "${PROJECT:-$(basename "$PWD")}" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-' | sed 's/^[_-]*//')"
NM_VOLUMES=(
  "${PROJECT}_haive_node_modules_root"
  "${PROJECT}_haive_node_modules_shared"
  "${PROJECT}_haive_node_modules_database"
  "${PROJECT}_haive_node_modules_api"
  "${PROJECT}_haive_node_modules_worker"
  "${PROJECT}_haive_node_modules_web"
  "${PROJECT}_haive_web_next"
)
APP_SERVICES=(api worker web)

# Build @haive/database then @haive/shared (shared depends on database) in a
# single throwaway container — one writer for the shared dist, which is what
# prevents the parallel-tsc corruption when several services build it at once.
build_libs() {
  say "Building database, shared, web-kit and modules (single writer)..."
  dc run --rm dev-libs
}

# Images are built before anything is removed, so a failed build leaves the running stack as it was.
build_images() {
  dc build "$@" || { local rc=$?; say "Build failed: the running stack was left as it was."; exit "$rc"; }
}

# Failed teardown steps are recorded, not fatal, so `up` still runs; teardown_verdict then exits 1.
TEARDOWN_FAILURES=()

teardown_failed() {
  TEARDOWN_FAILURES+=("$*")
  say "FAILED: $*"
}

# rm fails the same way for an absent volume and a held one, so only a volume that exists is tried.
remove_volumes() {
  local v holders
  for v in "$@"; do
    docker volume inspect "$v" >/dev/null 2>&1 || continue
    if ! docker volume rm "$v"; then
      holders=$(docker ps -a --filter "volume=$v" --format '{{.Names}}' 2>/dev/null | paste -sd, - || true)
      teardown_failed "volume $v was not removed (held by: ${holders:-no container listed})"
    fi
  done
}

teardown_verdict() {
  local f
  if [ "${#TEARDOWN_FAILURES[@]}" -eq 0 ]; then return 0; fi
  say "The stack was brought up, but these teardown steps failed:"
  for f in "${TEARDOWN_FAILURES[@]}"; do say "  - $f"; done
  exit 1
}

restart_stack() {
  dc rm -fs dev-libs || teardown_failed "removing dev-libs (dc rm -fs dev-libs) failed"
  gpu_note
  start_services --force-recreate "$@"
  teardown_verdict
}

rebuild_services() {
  local svc vols=()
  for svc in "$@"; do
    case "$svc" in
      api)    vols+=("${PROJECT}_haive_node_modules_api") ;;
      worker) vols+=("${PROJECT}_haive_node_modules_worker") ;;
      web)    vols+=("${PROJECT}_haive_node_modules_web" "${PROJECT}_haive_web_next") ;;
      *) say "rebuild: unknown service '$svc' (expected api, worker, or web)"; exit 1 ;;
    esac
  done
  say "Rebuilding $* (package-local node_modules). For a root/shared/database dependency change use 'rebuild' with no args."
  build_images "$@"
  dc rm -fs "$@" || true
  remove_volumes "${vols[@]}"
  gpu_note
  start_services "$@"
  teardown_verdict
}

rebuild_all() {
  say "Full rebuild: recreating app images + node_modules volumes. Data volumes untouched."
  # Build dev-libs too: it starts first (the depends_on gate) and mounts the shared
  # root node_modules volume, so a stale dev-libs image repopulates root with OLD
  # deps even though api/worker/web were rebuilt. Keep its image in lockstep.
  build_images dev-libs "${APP_SERVICES[@]}"
  dc rm -fs dev-libs "${APP_SERVICES[@]}" || true
  remove_volumes "${NM_VOLUMES[@]}"
  gpu_note
  start_services
  teardown_verdict
}

reset_stack() {
  say "Reset: full rebuild + wiping compiled dist/tsbuildinfo (stale/corrupt-build recovery). All data preserved."
  build_images dev-libs "${APP_SERVICES[@]}"
  dc rm -fs dev-libs "${APP_SERVICES[@]}" || true
  remove_volumes "${NM_VOLUMES[@]}"
  # Wipe the bind-mount compiled artifacts inside a container (host rm hits
  # EACCES on root-owned files); recreates the fresh volumes in the same pass.
  dc run --rm --no-deps --entrypoint sh dev-libs -c \
    "rm -rf packages/shared/dist packages/database/dist packages/web-kit/dist modules/*/dist external-modules/*/dist packages/shared/*.tsbuildinfo packages/database/*.tsbuildinfo packages/web-kit/*.tsbuildinfo" ||
    teardown_failed "the dist/tsbuildinfo wipe (dc run dev-libs) failed"
  gpu_note
  start_services
  teardown_verdict
}

usage() {
  cat <<'EOF'
Haive dev stack — one tool for the whole lifecycle.

  pnpm docker <cmd>            (or: bash scripts/dev.sh <cmd>)

Commands:
  up [svc...]        Start the stack (GPU-aware). Alias: run
  down               Stop the stack. Keeps all data (never -v).
  restart [svc...]   Rebuild libs once, then recreate service(s). Default: whole stack.
  logs [svc...]      Follow logs.
  status             Show service status. Alias: ps
  libs               Rebuild changed libraries (database, shared, web-kit) and modules.
  rebuild [svc...]   Pick up a dependency/lockfile change: rebuild image(s) + recreate
                     node_modules volumes. No args = full rebuild; a root/shared/database
                     dependency needs the full rebuild (those node_modules are shared).
  reset              Full rebuild + wipe compiled dist (recover a stale/corrupt build).
  sandbox-build      Build the cli-sandbox image by hand. The worker builds it itself when it
                     is missing or out of date, and rebuilds a hand-built one once to label it.
  migrate            Apply pending SQL migrations (packages/database/migrations).
  help               This text.

HAIVE_GPU=cpu <cmd>  Skip the GPU probes and boot Ollama on CPU on purpose.

rebuild/reset only ever touch the node_modules and .next caches — data volumes
(postgres/redis/repos/…), your own ddev-* projects, and per-task runtimes are
never touched. Never run `down -v` or `docker volume prune` against this stack — the
CLI auth volumes hold your logins and nothing can rebuild them. `docker image prune`
is survivable but not free: it deletes the locally-built haive-cli-sandbox and
haive-ddev-runner images, which the worker then rebuilds, costing minutes on the next
task.
EOF
}

# Refuses before anything is built or recreated when an external module pins a host-shared
# package to a range the host lock does not satisfy. No external-modules directory: nothing to check.
check_module_pins() {
  if [ "${HAIVE_SKIP_MODULE_PIN_CHECK:-}" = 1 ]; then
    say "HAIVE_SKIP_MODULE_PIN_CHECK=1 -> external module pin check skipped."
    return 0
  fi
  [ -d external-modules ] || return 0
  if ! command -v node >/dev/null 2>&1; then
    say "node not found on the host -> external module pin check skipped."
    return 0
  fi
  node scripts/check-module-pins.mjs . || exit 1
}

# --- dispatch ----------------------------------------------------------------
cmd="${1:-help}"
shift || true
case "$cmd" in
  up|run)        check_module_pins; gpu_guard "$cmd"; gpu_note; start_services "$@" ;;
  down)          dc down ;;
  logs)          dc logs -f "$@" ;;
  status|ps)     dc ps ;;
  libs)          check_module_pins; sync_credentials; reconcile_running; build_libs ;;
  restart)       check_module_pins; gpu_guard "$cmd"; restart_stack "$@" ;;
  rebuild)       check_module_pins; gpu_guard "$cmd"; if [ "$#" -eq 0 ]; then rebuild_all; else rebuild_services "$@"; fi ;;
  reset)         check_module_pins; gpu_guard "$cmd"; reset_stack ;;
  sandbox-build) dc --profile sandbox build cli-sandbox ;;
  migrate)       sync_credentials; reconcile_running; dc run --rm db-migrate ;;
  help|-h|--help) usage ;;
  *)             say "unknown command: $cmd"; echo; usage; exit 1 ;;
esac
