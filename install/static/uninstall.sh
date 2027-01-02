#!/bin/sh
#
# Remove THIS Haive install. Touches nothing that belongs to another install on this machine.
#
#   ./uninstall.sh              stack + this install's runtime data; your work is kept
#   ./uninstall.sh --purge      the above, plus repositories, credentials and built images
#   ./uninstall.sh --yes        skip the confirmation prompt
set -eu
cd "$(dirname "$0")"

# .env is data, never shell: each key reads as Docker Compose reads it, or the script stops.
env_refuse() {
  echo "Cannot read $1 in .env as Docker Compose would ($2). Nothing was changed." >&2
  exit 1
}

# Sets `value` to what Compose reads for $1 (and `keys` to every name .env assigns), or stops.
env_get() {
  [ -f .env ] || return 1
  found=1 keys="" number=0
  cr=$(printf '\r') bom=$(printf '\357\273\277') nbsp=$(printf '\302\240') nel=$(printf '\302\205')
  while IFS= read -r line || [ -n "$line" ]; do
    number=$((number + 1))
    [ "$number" -gt 1 ] || line=${line#"$bom"}
    line=${line%"$cr"}
    line=${line#"${line%%[![:space:]]*}"}
    case "$line" in '' | \#*) continue ;; esac
    case "$line" in
      export[[:space:]]*) line=${line#export}; line=${line#"${line%%[![:space:]]*}"} ;;
    esac
    name=${line%%[!A-Za-z0-9_.-]*}
    rest=${line#"$name"}
    rest=${rest#"${rest%%[![:space:]]*}"}
    case "$name$rest" in "$name="*) ;; *) env_refuse "${name:-a key}" "line $number is not KEY=value" ;; esac
    [ -n "$name" ] || env_refuse "a key" "line $number is not KEY=value"
    raw=${rest#=}
    raw=${raw#"${raw%%[![:space:]]*}"}
    case "$raw" in
      \"* | \'*)
        quote=${raw%"${raw#?}"}
        rest=${raw#?}
        while :; do
          case "$rest" in *"$quote"*) ;; *) env_refuse "$name" "its quote is not closed on line $number" ;; esac
          before=${rest%%"$quote"*}
          rest=${rest#*"$quote"}
          slashes=${before##*[!\\]}
          [ $((${#slashes} % 2)) -eq 1 ] || break
        done
        rest=${rest#"${rest%%[![:space:]]*}"}
        case "$rest" in '' | \#*) ;; *) env_refuse "$name" "text follows the closing quote on line $number" ;; esac ;;
    esac
    keys="$keys $name"
    if [ "$name" = "$1" ]; then assignment=$raw found=0; fi
  done < .env
  [ "$found" -eq 0 ] || return 1
  case "$assignment" in
    \"*)
      value=${assignment#?}
      value=${value%%\"*}
      case "$value" in *\\* | *\$*) env_refuse "$1" 'a backslash or $ inside double quotes' ;; esac ;;
    \'*)
      value=${assignment#?}
      value=${value%%\'*}
      slashes=${value##*[!\\]}
      [ $((${#slashes} % 2)) -eq 0 ] || env_refuse "$1" "an escaped quote inside single quotes" ;;
    *)
      value=${assignment%% \#*}
      value=${value%"${value##*[![:space:]]}"}
      case "$value" in
        *\$*) env_refuse "$1" 'a $ outside single quotes' ;;
        "$nbsp"* | *"$nbsp" | "$nel"* | *"$nel") env_refuse "$1" "a non-ASCII space around the value" ;;
      esac ;;
  esac
}

PURGE=0
ASSUME_YES=0
for arg in "$@"; do
  case "$arg" in
    --purge) PURGE=1 ;;
    --yes|-y) ASSUME_YES=1 ;;
    -h|--help)
      echo "usage: ./uninstall.sh [--purge] [--yes]"
      echo "  --purge  also remove cloned repositories, CLI credentials and this install's images"
      echo "  --yes    do not prompt"
      exit 0 ;;
    *) echo "unknown option: $arg (try --help)" >&2; exit 2 ;;
  esac
done

# Without .env the install id would default to `haive`, which may be another install.
if [ ! -f .env ] || [ ! -r .env ]; then
  echo "Cannot read path '$PWD/.env', which names this install, so nothing was removed." >&2
  exit 1
fi

# Only a channel install writes this key; its registry login is in .docker.
CHANNEL_INSTALL=0
if env_get HAIVE_CHANNEL_REGISTRY; then
  unset HAIVE_REGISTRY_TOKEN
  CHANNEL_INSTALL=1
fi

DC="docker compose -f docker-compose.yml -f docker-compose.run.yml"
ID=""; if env_get HAIVE_INSTALL_ID; then ID=$value; fi; : "${ID:=haive}"
PROJECT=""; if env_get COMPOSE_PROJECT_NAME; then PROJECT=$value; fi

# Compose gives shell exports priority over the .env values the operator confirms below.
# Without a project in .env, give Compose our fallback before it picks the directory name.
unset HAIVE_INSTALL_ID COMPOSE_PROJECT_NAME HAIVE_CHANNEL_REGISTRY COMPOSE_ENV_FILES COMPOSE_DISABLE_ENV_FILE
if [ -z "$PROJECT" ]; then
  PROJECT=$ID
  export COMPOSE_PROJECT_NAME="$PROJECT"
fi

# Runtime state: recreated from scratch on the next install. Losing it loses no work.
RUNTIME_VOLUMES="postgres_data redis_data mailpit_data ollama_data"
# Work: cloned repositories, uploaded bundles, CLI logins, the shared DDEV CA. Removed only
# under --purge, because "uninstall the app" and "delete my repositories" are different
# intentions and only one of them is reversible.
WORK_VOLUMES="repos bundles wrappers squid_configs ddev_ca npm_cache ddev_registry_cache"
# Image repositories this install BUILT. Enumerated, never matched with a `${ID}-*` wildcard:
# on the default id that glob also matches `haive-api`, `haive-worker` and `haive-web`, which is
# what a source checkout's compose build is called — so a wildcard purge would delete a
# developer's stack images from underneath them.
IMAGE_REPOS="${ID}-cli-sandbox ${ID}-sandbox ${ID}-ddev-runner"

# Without a daemon nothing can be removed, and nothing afterwards can be checked.
if ! docker info >/dev/null 2>&1; then
  echo "Cannot reach the Docker daemon, so nothing of the Haive install '${ID}' was removed." >&2
  echo "Start Docker, then run this again." >&2
  exit 1
fi

echo "Removing the Haive install '${ID}' (compose project ${PROJECT})."
if [ "$PURGE" -eq 1 ]; then
  echo "--purge: cloned repositories, CLI credentials and built images will ALSO be removed."
else
  echo "Your repositories and CLI logins will be KEPT. Re-run with --purge to remove them too."
fi
if [ "$ASSUME_YES" -eq 0 ]; then
  printf 'Type the install id to confirm: '
  read -r reply
  [ "$reply" = "$ID" ] || { echo "aborted."; exit 1; }
fi

# An image can declare a volume compose mounts nothing on (Postgres: /var/lib/postgresql), and
# Docker then creates an unnamed one. Only a container says whose it is, so they are listed while
# the containers still exist. Not `down -v`: that also takes the shared, globally named volumes.
# A listing that fails is not an empty one: `down` would then remove the containers that name
# these volumes, and the closing check would never see them. So stop before anything is removed.
discovery_failed() {
  echo "Could not list the containers of the Haive install '${ID}' ($1), so nothing was removed." >&2
  echo "Check that Docker is answering, then run this again." >&2
  exit 1
}
ANONYMOUS_VOLUMES=""
if [ "$PURGE" -eq 1 ]; then
  by_project=$(docker ps -aq --filter "label=com.docker.compose.project=${PROJECT}" 2>/dev/null) \
    || discovery_failed "docker ps by compose project"
  by_name=$(docker ps -aq --filter "name=^${ID}-" 2>/dev/null) || discovery_failed "docker ps by name"
  for c in $by_project $by_name; do
    if mounts=$(docker inspect "$c" --format '{{range .Mounts}}{{println .Name}}{{end}}' 2>/dev/null); then
      for v in $(printf '%s\n' "$mounts" | grep -xE '[0-9a-f]{64}'); do
        ANONYMOUS_VOLUMES="$ANONYMOUS_VOLUMES $v"
      done
      continue
    fi
    # A container that ended between the listing and here (a task sandbox run with --rm) is not a
    # failure; one that still exists, or a daemon that stopped answering, is.
    still=$(docker ps -aq --filter "id=$c" 2>/dev/null) || discovery_failed "docker inspect $c"
    [ -z "$still" ] || discovery_failed "docker inspect $c"
  done
fi

if [ "$CHANNEL_INSTALL" -eq 1 ]; then
  rm -rf .docker
fi

# `down` first, so compose STOPS its own services rather than having them killed underneath it.
# The work volumes survive a default uninstall and a worker can be mid-write to one of them.
if ! $DC down; then
  echo "  docker compose down failed (see above); the check at the end lists what is left."
fi

# Containers the WORKER creates — per-task sandboxes, terminals, DDEV and app runners, the
# registry — are plain `docker run` and are NOT part of the compose project, so `down` neither
# stops them nor removes them. While one is attached the project network is still in use, which
# is why `down` reports "resource is still in use" and leaves the network behind.
swept=0
for c in $(docker ps -aq --filter "name=^${ID}-" 2>/dev/null); do
  if docker rm -f "$c" >/dev/null 2>&1; then swept=$((swept + 1)); fi
done
[ "$swept" -gt 0 ] && echo "  removed ${swept} container(s) outside the compose project"

# Now nothing THIS install owns holds them. A network that is already gone is a silent no-op, but
# one that REFUSES is reported: something outside this install is still attached to it, and the
# closing "everything is gone" line would otherwise be a lie. MEASURED — a container created
# outside the install kept its network alive through a --purge that claimed success.
for n in $(docker network ls -q --filter "name=^${ID}-" 2>/dev/null); do
  name=$(docker network inspect "$n" --format '{{.Name}}' 2>/dev/null || printf '%s' "$n")
  if docker network rm "$n" >/dev/null 2>&1; then
    echo "  removed network ${name}"
  else
    attached=$(docker network inspect "$n" --format '{{range .Containers}}{{.Name}} {{end}}' 2>/dev/null || true)
    echo "  COULD NOT remove network ${name} — still attached: ${attached:-unknown}"
  fi
done

# rm fails the same way for an absent volume and a held one, so only a volume that exists is tried.
remove_volume() {
  docker volume inspect "$1" >/dev/null 2>&1 || return 0
  if docker volume rm "$1" >/dev/null 2>&1; then
    echo "  removed $1"
  else
    holders=$(docker ps -a --filter "volume=$1" --format '{{.Names}}' 2>/dev/null | paste -sd, -)
    echo "  COULD NOT remove volume $1 — held by: ${holders:-no container listed}"
  fi
}

for v in $RUNTIME_VOLUMES; do
  remove_volume "${PROJECT}_${v}"
done

if [ "$PURGE" -eq 1 ]; then
  for v in $WORK_VOLUMES; do
    remove_volume "${ID}_${v}"
  done
  # Per-task auth and IDE volumes are created at runtime, so they are found rather than listed.
  for v in $(docker volume ls -q --filter "name=^${ID}_cli_auth_" 2>/dev/null) \
           $(docker volume ls -q --filter "name=^${ID}_ide_" 2>/dev/null); do
    remove_volume "$v"
  done
  for v in $ANONYMOUS_VOLUMES; do
    remove_volume "$v"
  done
  for repo in $IMAGE_REPOS; do
    for img in $(docker images -q "$repo" 2>/dev/null | sort -u); do
      if docker rmi -f "$img" >/dev/null 2>&1; then echo "  removed image $repo"; fi
    done
  done
  # Replicated environments are `<id>-env-<slug>`, one repository per project, so they are
  # matched on the prefix rather than enumerated.
  for img in $(docker images --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | grep "^${ID}-env-" || true); do
    if docker rmi -f "$img" >/dev/null 2>&1; then echo "  removed image $img"; fi
  done
else
  echo ""
  echo "Kept, because it holds your work rather than this install's runtime state:"
  if ! docker info >/dev/null 2>&1; then
    echo "  (unknown: Docker stopped answering, so the volumes could not be listed)"
  else
    kept=0
    for v in $WORK_VOLUMES; do
      docker volume inspect "${ID}_${v}" >/dev/null 2>&1 && { echo "  ${ID}_${v}"; kept=$((kept + 1)); }
    done
    for v in $(docker volume ls -q --filter "name=^${ID}_cli_auth_" 2>/dev/null) \
             $(docker volume ls -q --filter "name=^${ID}_ide_" 2>/dev/null); do
      echo "  $v"; kept=$((kept + 1))
    done
    [ "$kept" -eq 0 ] && echo "  (nothing — this install never cloned a repository or logged a CLI in)"
  fi
  echo ""
  echo "To remove those too, re-run:  ./uninstall.sh --purge"
fi

# One final look decides the closing message and the exit status; a listing that fails is "unknown", not empty.
left=""
unchecked=0
shown=0
add() {
  left="${left}$1 $2
"
}

removes_volume() {
  for k in $RUNTIME_VOLUMES; do if [ "$1" = "${PROJECT}_${k}" ]; then return 0; fi; done
  if [ "$PURGE" -eq 0 ]; then return 1; fi
  for k in $WORK_VOLUMES; do if [ "$1" = "${ID}_${k}" ]; then return 0; fi; done
  case "$1" in "${ID}_cli_auth_"* | "${ID}_ide_"*) return 0 ;; esac
  case " $ANONYMOUS_VOLUMES " in *" $1 "*) return 0 ;; esac
  return 1
}

removes_image() {
  case " $IMAGE_REPOS " in *" ${1%:*} "*) return 0 ;; esac
  case "$1" in "${ID}-env-"*) return 0 ;; esac
  return 1
}

show_left() {
  names=""
  for n in $(printf '%s' "$left" | sed -n "s/^$1 //p" | sort -u); do names="${names:+$names }$n"; done
  if [ -n "$names" ]; then
    if [ "$shown" -eq 0 ]; then echo "Still here, so this is NOT a clean uninstall:"; fi
    shown=1
    echo "  $2"
    echo "    $3 $names"
  fi
}

listing=$(docker ps -a --filter "name=^${ID}-" --format '{{.Names}}' 2>/dev/null) || unchecked=1
for c in $listing; do add container "$c"; done
listing=$(docker ps -a --filter "label=com.docker.compose.project=${PROJECT}" --format '{{.Names}}' 2>/dev/null) || unchecked=1
for c in $listing; do add container "$c"; done
listing=$(docker network ls --filter "name=^${ID}-" --format '{{.Name}}' 2>/dev/null) || unchecked=1
for n in $listing; do add network "$n"; done
listing=$(docker volume ls -q 2>/dev/null) || unchecked=1
for v in $listing; do if removes_volume "$v"; then add volume "$v"; fi; done
if [ "$PURGE" -eq 1 ]; then
  listing=$(docker images --format '{{.Repository}}:{{.Tag}}' 2>/dev/null) || unchecked=1
  for img in $listing; do if removes_image "$img"; then add image "$img"; fi; done
fi

echo ""
show_left container containers "docker rm -f"
show_left network networks "docker network rm"
show_left volume volumes "docker volume rm"
show_left image images "docker rmi -f"
if [ "$unchecked" -eq 1 ]; then
  echo "Docker stopped answering while this was checked, so more than the above may be left."
fi
if [ "$shown" -eq 1 ] || [ "$unchecked" -eq 1 ]; then
  echo "Once that is dealt with, run this again with the same options to confirm."
  exit 1
fi

if [ "$PURGE" -eq 1 ]; then
  echo "Everything this install owned is gone."
  echo "Delete this directory to finish:"
  echo "  rm -rf $(pwd)"
else
  echo "The stack is gone either way; delete this directory when you are done with it."
fi
