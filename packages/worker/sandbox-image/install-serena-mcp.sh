#!/bin/sh
# Bakes the Serena MCP server into an image so it starts with no network: a uv-managed CPython 3.13
# and a venv holding serena-agent and its dependencies, installed from the hashed lock beside
# this script into /opt/haive-serena-<version>. Runs as root at image build time and is a
# no-op when that tree was built from this lock and this script.
set -eu
umask 022

here="$(cd "$(dirname "$0")" && pwd)"
lock="$here/serena-mcp-requirements.txt"
# The toolchain is pinned with the lock: this uv, not the image's own (old on some Alpine
# releases, absent on bespoke bases), fetches this CPython.
uv_version="0.12.5"
python_version="3.13.15"

version="$(sed -n 's/^# serena-agent==\([^[:space:];\\]*\).*/\1/p' "$lock")"
case "$version" in
  '' | *[!0-9A-Za-z._+-]*)
    echo "haive: $lock does not pin serena-agent" >&2
    exit 1
    ;;
esac
root="/opt/haive-serena-$version"

# A base the locked wheels cannot be installed on: do not turn an optional navigation server into
# a failed task image, or silently resolve or build another dependency. The image's labels are
# constant, so the reason is also written into the tree, which then holds nothing else.
skip() {
  echo "haive: Serena MCP SKIPPED: $1" >&2
  mkdir -p "$root"
  printf '%s\n' "$1" > "$root/install.skipped"
  exit 0
}
# Locked psutil 7.0.0 has no CPython 3.13 musllinux wheel.
if ! libc_release="$(getconf GNU_LIBC_VERSION 2>/dev/null)"; then
  skip "glibc base required by the locked CPython 3.13 wheels"
fi
# The lock's floor: the highest minimum glibc of its wheels (tiktoken 0.12.0, manylinux_2_28).
glibc_floor="2.28"
libc_version="${libc_release##* }"
if [ "$(printf '%s\n%s\n' "$glibc_floor" "$libc_version" | sort -V | head -n 1)" != "$glibc_floor" ]; then
  skip "glibc $libc_version is older than the $glibc_floor the locked wheels need"
fi
# Everything that decides the tree: the hashed lock, and the script that carries the uv and
# CPython pins.
stamp="$(cat "$lock" "$here/serena-mcp-build-requirements.txt" "$0" "$here"/serena-*.json "$here/serena-launch.sh" | sha256sum | cut -d' ' -f1)"

if [ "$(cat "$root/install.sha256" 2>/dev/null || true)" = "$stamp" ]; then
  exit 0
fi
if ! command -v curl >/dev/null 2>&1; then
  echo "haive: curl is required to bake the Serena MCP server and was not found" >&2
  exit 1
fi

# uv's own release tarball, checked against the sha256 astral publishes beside it, rather than its
# installer script, which nothing would check. uv in turn checks the CPython it downloads against
# the hashes built into it, and the lock carries a hash for every wheel.
arch="$(uname -m)"
libc=gnu
if [ -e "/lib/ld-musl-$arch.so.1" ]; then libc=musl; fi
case "$arch-$libc" in
  x86_64-gnu) uv_sha256=68a509da24b06b4223a1c0175fb5eb5bc79342b76cbeff0cfe51ac3f5b17b6b2 ;;
  aarch64-gnu) uv_sha256=9bf43b4d1a07665bf64d4c4e710930b382321a785e0eb10aac07f46471f86a31 ;;
  x86_64-musl) uv_sha256=a4742988791c9aeae68c78150d6cba762062ad2a47e53738c2779d2b596bfcdb ;;
  aarch64-musl) uv_sha256=8767a0e77f2cd45436401b1b42bf7e9ed5a4a91a74a5305d6fe93249d0f6dbc5 ;;
  *)
    echo "haive: no pinned uv build for $arch-$libc" >&2
    exit 1
    ;;
esac
uv_target="uv-$arch-unknown-linux-$libc"

tools="$(mktemp -d)"
trap 'rm -rf "$tools"' EXIT
curl -fsSL -o "$tools/uv.tar.gz" "https://github.com/astral-sh/uv/releases/download/$uv_version/$uv_target.tar.gz"
if [ "$(sha256sum "$tools/uv.tar.gz" | cut -d' ' -f1)" != "$uv_sha256" ]; then
  echo "haive: $uv_target.tar.gz does not match its pinned sha256" >&2
  exit 1
fi
tar -xzf "$tools/uv.tar.gz" -C "$tools"
uv="$tools/$uv_target/uv"

rm -rf "$root"
mkdir -p "$root"
# Only the interpreter uv downloads into the tree (never the image's own python) and no cache.
export UV_PYTHON_INSTALL_DIR="$root/python" UV_PYTHON_PREFERENCE=only-managed UV_PYTHON_DOWNLOADS=automatic UV_NO_CACHE=1
"$uv" venv --python "$python_version" "$root/venv"
# hatchling and all build requirements are hashed in the same lock. Seed those wheels first;
# source installation then uses only those tools, never an isolated unpinned build environment.
"$uv" pip install --python "$root/venv/bin/python" --only-binary :all: --require-hashes -r "$here/serena-mcp-build-requirements.txt"
"$uv" pip install --python "$root/venv/bin/python" --no-build-isolation --require-hashes --only-binary serena-agent --compile-bytecode -r "$lock"
"$root/venv/bin/python" -I -c 'from importlib.metadata import version; assert version("serena-agent") == "2.1.0"; import serena.cli'

mkdir -p "$root/bin"
cp "$here/serena-launch.sh" "$root/bin/haive-serena"
chmod 0755 "$root/bin/haive-serena"

mkdir -p "$root/config" "$root/notices"
for name in serena-config serena-project serena-context serena-mode serena-system-prompt; do
  cp "$here/$name.json" "$root/config/$name.json"
done
# The installed wheel includes the upstream GPL license; ship an explicit notice and source pointer.
"$root/venv/bin/python" -I -c 'from importlib.metadata import distribution; import shutil,sys; d=distribution("serena-agent"); f=next(f for f in d.files if str(f).endswith("licenses/LICENSE")); shutil.copyfile(d.locate_file(f), sys.argv[1])' "$root/notices/LICENSE"
printf '%s\n' 'Serena v2.1.0 — GPL-3.0-or-later (SolidLSP: MIT).' 'Source: https://github.com/oraios/serena' 'Commit: 5e4f5cd173c7ff3eed37ee3f1de6c266b937c5dc' 'Archive: https://codeload.github.com/oraios/serena/tar.gz/5e4f5cd173c7ff3eed37ee3f1de6c266b937c5dc' > "$root/notices/SOURCE"
chmod -R a+rX,go-w "$root"
echo "$stamp" > "$root/install.sha256"
