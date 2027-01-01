#!/usr/bin/env bash

usage() {
  cat <<'USAGE'
Usage: markdown-to-pdf [--force] INPUT.md [OUTPUT.pdf]

Typesets a Markdown file, with its Mermaid diagrams, as a PDF and prints the PDF's path.
Without OUTPUT.pdf it is written beside the input, under the same name.

Options:
  --force     Replace OUTPUT.pdf if it exists
  -h, --help  Show this help

Example: markdown-to-pdf --force notes/design.md design.pdf
USAGE
}

die() {
  echo "markdown-to-pdf: $1" >&2
  exit "${2:-1}"
}

refuse() {
  die "$1; see markdown-to-pdf --help" 2
}

force=
files=()
while (($#)); do
  case $1 in
    -h | --help)
      usage
      exit
      ;;
    --force) force=1 ;;
    --)
      shift
      files+=("$@")
      break
      ;;
    -*) refuse "unknown option $1" ;;
    *) files+=("$1") ;;
  esac
  shift
done
((${#files[@]})) || refuse "INPUT.md is missing"
((${#files[@]} <= 2)) || refuse "too many files: ${files[*]:2}"

input=${files[0]}
[[ -f $input ]] || die "no such file: $input"
name=${input##*/}
folder=${input%"$name"}
[[ $name != ?*.* ]] || name=${name%.*}
output=${files[1]:-$folder$name.pdf}
[[ ! $output -ef $input ]] || die "the output would replace $input; name another file"
[[ -n $force || ! -e $output ]] || die "$output exists; pass --force to replace it"
# pandoc would read a leading dash as an option.
[[ $input != -* ]] || input=./$input
[[ $output != -* ]] || output=./$output

workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT

puppeteer_config="$workdir/puppeteer.json"
echo '{"args":["--no-sandbox"]}' >"$puppeteer_config"

# htmlLabels renders node text in <foreignObject>, which rsvg-convert (pandoc's SVG
# rasterizer for LaTeX) can't read, so labels vanish from the PDF. Force plain <text>.
mermaid_config="$workdir/mermaid-config.json"
echo '{"flowchart":{"htmlLabels":false},"htmlLabels":false}' >"$mermaid_config"

rendered="$workdir/rendered.md"
touch "$rendered"

diagram_count=0
diagram=""

while IFS= read -r line || [[ -n $line ]]; do
  if [[ -z $diagram && $line == '```mermaid' ]]; then
    diagram_count=$((diagram_count + 1))
    diagram="$workdir/diagram-$diagram_count"
    touch "$diagram.mmd"
  elif [[ -z $diagram ]]; then
    printf '%s\n' "$line" >>"$rendered"
  elif [[ $line != '```' ]]; then
    printf '%s\n' "$line" >>"$diagram.mmd"
  else
    mmdc --puppeteerConfigFile "$puppeteer_config" --configFile "$mermaid_config" -i "$diagram.mmd" -o "$diagram.svg" --backgroundColor transparent
    printf '![](%s)\n' "$diagram.svg" >>"$rendered"
    diagram=""
  fi
done <"$input"

[[ -z $diagram ]] || die "unclosed Mermaid block in $input"

pandoc "$rendered" \
  --resource-path="$workdir:$(dirname "$input")" \
  --from=markdown+smart \
  --template="$MARKDOWN_TO_PDF_TEMPLATE" \
  --pdf-engine=xelatex \
  --highlight-style=tango \
  --toc \
  --number-sections \
  -V colorlinks=true \
  -o "$output"

echo "$output"
