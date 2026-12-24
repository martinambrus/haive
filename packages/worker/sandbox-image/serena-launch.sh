#!/bin/sh
# haive-serena <project-dir>: the baked Serena MCP server, PHP only and read-only. Serena writes to a
# fresh private SERENA_HOME under /tmp and intelephense to ~/.config/intelephense, never the project.
set -eu

project="${1:?usage: haive-serena <project-dir>}"
if [ -e "$project/.haive/worktrees" ]; then
  echo "haive-serena: refusing $project: it is a repository root (has .haive/worktrees)" >&2
  exit 1
fi
if [ -e /haive/serena-off ]; then
  echo "haive-serena: refusing: this run has navigation turned off" >&2
  exit 1
fi

root="$(cd "$(dirname "$0")/.." && pwd)"
# Fixed /tmp: an inherited TMPDIR must not place files in the project.
home="$(mktemp -d /tmp/haive-serena.XXXXXX)"
# Serena falls back to the repository's own .serena when the configured folder is missing.
mkdir -p "$home/project/.serena" "$home/prompt_templates" "$home/language_servers/static" "$home/tmp"
"$root/venv/bin/python" -I -c 'import json,sys; c=json.load(open(sys.argv[1])); c["project_serena_folder_location"]=sys.argv[2]; json.dump(c,open(sys.argv[3],"w"),indent=2)' \
  "$root/config/serena-config.json" "$home/project/.serena" "$home/serena_config.yml"
cp "$root/config/serena-project.json" "$home/project/.serena/project.yml"
cp "$root/config/serena-system-prompt.json" "$home/prompt_templates/system_prompt.yml"

export SERENA_HOME="$home" SERENA_USAGE_REPORTING=false TMPDIR="$home/tmp"
exec "$root/venv/bin/python" -I -c 'import os
from solidlsp.ls import SolidLanguageServer as S
walk = S.request_full_symbol_tree
def one_file(self, within_relative_path=None):
    if not within_relative_path or os.path.isdir(os.path.join(self.repository_root_path, within_relative_path)):
        raise ValueError("relative_path must name one file. To find a definition by name, search the text first (rag_search or grep), then pass that file.")
    return walk(self, within_relative_path)
S.request_full_symbol_tree = one_file
from serena.cli import top_level
top_level()' start-mcp-server \
  --project "$project" \
  --context "$root/config/serena-context.json" \
  --mode "$root/config/serena-mode.json" \
  --agent-interface tools \
  --transport stdio \
  --enable-web-dashboard false \
  --open-web-dashboard false \
  --enable-gui-log-window false
