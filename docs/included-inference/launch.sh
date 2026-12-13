#!/bin/sh
set -eu
umask 077
cd "$HOME/work"
IFS= read -r LLAMACTL_INCLUDED_TOKEN < "$HOME/token"
export LLAMACTL_INCLUDED_TOKEN
: "${LLAMACTL_INCLUDED_TOKEN:?missing scoped token}"
exec "$1" --no-install --no-env-file "$2/dist/bin.js" --quiet-startup \
  --pi-package-dir "$3" \
  --agent-dir "$HOME/profile" --session-dir "$HOME/sessions" --model "$4"
