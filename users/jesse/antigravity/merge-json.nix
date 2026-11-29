{ jq, writeShellApplication }:
writeShellApplication {
  name = "antigravity-merge-json";
  runtimeInputs = [ jq ];
  text = ''
    base=$1
    target=$2
    existing='{}'
    if [[ -s $target ]] && jq -e 'type == "object"' "$target" >/dev/null 2>&1; then
      existing=$(<"$target")
    fi
    mkdir -p "$(dirname "$target")"
    tmp=$(mktemp "$target.XXXXXX")
    trap 'rm -f "$tmp"' EXIT
    jq --slurpfile base "$base" '. * $base[0]' <<<"$existing" >"$tmp"
    chmod 600 "$tmp"
    mv -f "$tmp" "$target"
  '';
}
