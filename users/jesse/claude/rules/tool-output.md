# Tool output

Every tool result is re-read on every later turn, so keep each under about 10 KB.

- Bound commands whose output size is unknown. Send build, test, lint and other verbose output to a log file (`cmd > "$log" 2>&1; echo "exit=$?"`) and read it with `tail`, `grep -m` or `sed -n`; reread the log instead of re-running.
- Read large files in ranges, cap searches (`rg -l`, `rg -m`), and filter JSON with `jq`. Never print base64, binary, minified or generated data.
- In Codex code-mode cells, bound a value before returning it with `text()`.
