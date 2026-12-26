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

set -e

CHECK="$(cd "$(dirname "$0")" && pwd)/lib-build-stamp.mjs"
cd "${APP_DIR:-/app}"
set -- packages/database packages/shared packages/web-kit modules/* external-modules/*

# Deliberately not `set -e`-fatal: the outputs still need handing back after a FAILED
# build, or a half-written dist stays root-owned and the next host build cannot repair it.
rc=0
for pkg do
  [ -f "$pkg/package.json" ] || continue
  if digest=$(node "$CHECK" "$pkg"); then
    echo "dev-libs: skip $pkg"
    continue
  fi

  # Invalidate first. A failed build can leave partial output even if the source is reverted.
  stamp="$pkg/dist/.haive-build-inputs"
  rm -f "$stamp" || true
  echo "dev-libs: build $pkg"
  pnpm --filter "./$pkg" build || { rc=$?; break; }
  if [ -n "$digest" ]; then
    (set -C; printf '%s\n' "$digest" > "$stamp") || echo "dev-libs: could not stamp $pkg" >&2
  fi
done

# The repo's owner as the container sees it, so no UID/GID has to be plumbed in from the
# host. A mount that cannot represent ownership makes this a harmless no-op rather than a
# build failure — WSL2 plus a Linux-filesystem mount is the supported case (CLAUDE.md,
# Constraints), and that is where it matters.
OWNER="$(stat -c '%u:%g' . 2>/dev/null || true)"
if [ -n "$OWNER" ]; then
  for pkg do
    [ -d "$pkg/dist" ] || continue
    find "$pkg/dist" \( ! -user "${OWNER%:*}" -o ! -group "${OWNER#*:}" \) \
      -exec chown -h "$OWNER" {} + 2>/dev/null || true
  done
fi

exit "$rc"
