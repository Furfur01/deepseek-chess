#!/data/data/com.termux/files/usr/bin/sh
set -eu

script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
echo "Termux 本机模式将只监听 127.0.0.1；请在同一台安卓设备的浏览器打开输出地址。"
exec sh "$script_dir/start-unix.sh" "$@" --mode termux
