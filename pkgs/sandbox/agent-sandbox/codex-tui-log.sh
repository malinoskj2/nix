# shellcheck shell=bash
# The TUI logs each turn's diff under $CODEX_HOME/log/tui and has no setting for it. It needs a
# directory there, so a file in its place turns that log off.
codex_log=${CODEX_HOME:-$HOME/.codex}/log
if [[ -d ${codex_log%/log} && ! -e $codex_log/tui ]]; then
  (umask 077 && mkdir -p "$codex_log" && : >"$codex_log/tui") 2>/dev/null || :
fi
