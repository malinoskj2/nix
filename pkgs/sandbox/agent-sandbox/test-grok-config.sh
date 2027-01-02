#!/usr/bin/env bash
# Runs Grok itself on the configuration the sandbox image gives it: a key Grok doesn't know only
# warns, and a pin it can't read would leave data collection or API keys on.

config=$1
home=$PWD/home
project=$PWD/project
mkdir -p "$home/.grok/skills/shared" "$home/.grok/rules" "$home/.claude/skills/claude-only" "$project"
echo '# Shared' >"$home/.grok/AGENTS.md"
echo '# Rule' >"$home/.grok/rules/rule.md"
echo '# Claude' >"$home/.claude/CLAUDE.md"
echo '# Project' >"$project/CLAUDE.md"
for skill in .grok/skills/shared .claude/skills/claude-only; do
  printf -- '---\nname: %s\ndescription: A skill.\n---\n' "${skill##*/}" >"$home/$skill/SKILL.md"
done

in_sandbox() {
  bwrap --dev-bind / / --tmpfs /etc --ro-bind "$config" /etc/grok --chdir "$project" -- \
    env -i "HOME=$home" "PATH=$PATH" GROK_FOLDER_TRUST=0 "$@"
}
expect() {
  if ! jq -e "$2" inspected.json >/dev/null; then
    echo "Grok's configuration: $1" >&2
    jq "${3:-.}" inspected.json >&2
    exit 1
  fi
}

in_sandbox grok inspect --json >inspected.json
in_sandbox grok inspect >inspected.txt
if grep -A5 'Config Warnings' inspected.txt; then
  exit 1
fi
expect 'the folder is trusted' '.projectTrusted'
expect 'API keys are refused' '.loginPolicy.apiKeyAuthDisabled'
expect 'every blocked command loads' '.permissions.loaded == 8 and .permissions.skipped == []'
expect 'nothing is imported from other agents' \
  '[.externalCompat | .. | objects | .enabled | booleans] | length > 10 and (any | not)' '.externalCompat'
jq -e '
  [.projectInstructions[] | select(.disabled != true) | .path] as $read |
  ["/home/.grok/AGENTS.md", "/home/.grok/rules/rule.md", "/etc/grok/rules/agent-sandbox.md", "/project/CLAUDE.md"] |
  all(. as $end | any($read[]; endswith($end)))
' inspected.json >/dev/null
jq -r '.mcpServers[].name' inspected.json | sort >servers
grep -oP '^\[mcp_servers\.\K[^].]+(?=\]$)' "$config/managed_config.toml" | sort -u >expected
diff expected servers

key=$(head -c 24 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9')
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}' |
  (cat && sleep 5) |
  in_sandbox env "XAI_API_KEY=$key" timeout 20 grok --always-approve agent --always-approve stdio |
  head -n 1 >initialized.json
jq -e '.result.authMethods | length > 0 and all(.id != "xai.api_key")' initialized.json
in_sandbox grok --always-approve --permission-mode bypassPermissions --version
