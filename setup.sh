#!/bin/sh
set -eu
cd -P -- "$(dirname "$0")"
PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
export PATH
if [ "$(uname -s)" != Darwin ] || ! /usr/bin/xcode-select -p >/dev/null 2>&1; then
  echo 'Use macOS with Command Line Tools installed (xcode-select --install).' >&2
  exit 1
fi
exec /usr/bin/python3 -I -S -B full/install.py "$@"
