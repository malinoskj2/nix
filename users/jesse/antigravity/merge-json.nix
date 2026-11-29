{ jq, writeShellApplication }:
writeShellApplication {
  name = "antigravity-merge-json";
  runtimeInputs = [ jq ];
  text = ''
    base=$1
    target=$2
    mkdir -p "$(dirname "$target")"
    tmp=$(mktemp "$target.XXXXXX")
    trap 'rm -f "$tmp"' EXIT
    if [[ -s $target ]]; then
      if ! jq -e -s --slurpfile base "$base" '
        if length != 1 or (.[0] | type != "object") then
          error("expected one JSON object")
        elif (.[0] | has("mcpServers") and (.mcpServers | type != "object")) then
          error("expected mcpServers to be an object")
        else .[0] * $base[0] end
      ' "$target" >"$tmp"; then
        printf 'antigravity-merge-json: cannot merge %s; file left untouched\n' "$target" >&2
        exit 1
      fi
    else
      cat "$base" >"$tmp"
    fi
    chmod 600 "$tmp"
    mv -f "$tmp" "$target"
  '';
}
