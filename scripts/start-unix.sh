#!/usr/bin/env sh
set -eu

if ! command -v node >/dev/null 2>&1; then
  echo "找不到 Node.js。请先安装 Node.js 24 或更高版本。" >&2
  exit 1
fi

node_major="$(node -p 'Number(process.versions.node.split(".")[0])')"
if [ "$node_major" -lt 24 ]; then
  echo "需要 Node.js 24 或更高版本；当前版本是 $(node --version)。" >&2
  exit 1
fi

script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
exec node "$script_dir/start.mjs" "$@"
