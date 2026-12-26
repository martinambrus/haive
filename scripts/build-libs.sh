#!/bin/sh
# Build the libraries and modules. Runs INSIDE the dev-libs container.
#
# The container has no USER, so it runs as root and everything it writes onto the bind
# mount lands root-owned — while the developer is uid 1000 and builds these same
# packages on the host, because turbo's `typecheck` and `test` tasks both declare
# `dependsOn: ["^build"]`. Two writers, one directory, and `dist/` is gitignored, so a
# fresh clone gets whichever owner happened to build first. Whoever loses cannot write.
#
# MEASURED: with packages/shared/dist/review root-owned, `pnpm --filter @haive/shared
# build` on the host exits 2 with five `error TS5033: Could not write file ... EACCES`.
# That is `pnpm test` and `pnpm typecheck` failing for a developer who did nothing wrong
# except run `pnpm docker:dev` first — and the error names permissions, so it reads like a
# broken machine rather than a build that has two owners.
#
# Return mismatched outputs to the repo owner so host builds can write even after a
# split checkout. Skip unchanged builds AND leave correctly owned files alone. MEASURED
# on Node 26 with fs.watchFile polling every 100 ms, even chown to the same owner fires
# the listener (ctime changes), as does rewriting identical bytes. A read does not.
# Otherwise a web-only restart can restart the polling worker and interrupt CLI work.
#
# pnpm orders modules by dependency. No first-party module depends on another,
# so a module change does not invalidate other modules' stamps.

set -e

CHECK="$(cd "$(dirname "$0")" && pwd)/lib-build-stamp.mjs"
cd "${APP_DIR:-/app}"
set -- packages/database packages/shared packages/web-kit

# Deliberately not `set -e`-fatal: the outputs still need handing back after a FAILED
# build, or a half-written dist stays root-owned and the next host build cannot repair it.
rc=0
# Serialize pwd so each dependency is listed before its dependents. pnpm also
# prints notices to stdout when a filter matches no projects.
root=$(pwd -P)
modules=$(pnpm -r --sort --workspace-concurrency=1 \
  --filter './modules/*' --filter './external-modules/*' exec /bin/pwd) || rc=$?
# pnpm prints its errors to stdout, which the capture above swallowed.
[ "$rc" -eq 0 ] || printf 'dev-libs: cannot list modules:\n%s\n' "$modules" >&2
while IFS= read -r dir; do
  case "$dir" in
    "$root"/modules/*|"$root"/external-modules/*) set -- "$@" "${dir#"$root"/}" ;;
  esac
done <<EOF
$modules
EOF

for pkg do
  [ "$rc" -eq 0 ] || break
  [ -f "$pkg/package.json" ] || continue
  if digest=$(node "$CHECK" "$pkg"); then
    echo "dev-libs: skip $pkg"
    continue
  fi

  # Invalidate first. A failed build can leave partial output even if the source is reverted.
  stamp="$pkg/dist/.haive-build-inputs"
  # Same inputs as the stamp means dist changed behind our back (a hand edit, a deleted
  # file). Incremental tsc trusts dist/.tsbuildinfo and re-emits nothing then (MEASURED:
  # an edited dist/index.js survived the rebuild), so drop it for a full emit.
  if [ -n "$digest" ] && [ "$(cut -d' ' -f1 "$stamp" 2>/dev/null)" = "$digest" ]; then
    rm -f "$pkg"/dist/.tsbuildinfo* 2>/dev/null || true
  fi
  rm -f "$stamp" || true
  echo "dev-libs: build $pkg"
  pnpm --filter "./$pkg" build || { rc=$?; break; }
  if [ -n "$digest" ]; then
    node "$CHECK" "$pkg" --stamp "$digest" || true
  fi
done

# The repo's owner as the container sees it, so no UID/GID has to be plumbed in from the
# host. A mount that cannot represent ownership makes this a harmless no-op rather than a
# build failure — WSL2 plus a Linux-filesystem mount is the supported case (CLAUDE.md,
# Constraints), and that is where it matters.
OWNER="$(stat -c '%u:%g' . 2>/dev/null || true)"
if [ -n "$OWNER" ]; then
  for pkg in packages/database packages/shared packages/web-kit modules/* external-modules/*; do
    [ -d "$pkg/dist" ] || continue
    find "$pkg/dist" \( ! -user "${OWNER%:*}" -o ! -group "${OWNER#*:}" \) \
      -exec chown -h "$OWNER" {} + 2>/dev/null || true
  done
fi

exit "$rc"
