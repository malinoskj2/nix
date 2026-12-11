# shellcheck shell=bash
features=()
args=()
while (($#)); do
  case $1 in
    --)
      args+=("$@")
      break
      ;;
    # Lets the TUI's Cloud backend (Ctrl-X B, then Ctrl-X E) see ChatGPT Work cloud environments.
    --cloud)
      features=(--enable tui_multi_backend)
      args+=("$1")
      ;;
    *) args+=("$1") ;;
  esac
  shift
done

exec "$CODEX" "${features[@]}" "${args[@]}"
