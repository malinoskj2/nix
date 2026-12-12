# shellcheck shell=bash
# A launch on a model with its own settings gets them as -c overrides. App servers are left
# alone: their clients pick a model per thread.
model=
server=
value_of=
for arg in "$@"; do
  if [[ -n $value_of ]]; then
    if [[ $value_of == model ]]; then
      model=$arg
    elif [[ $arg =~ ^model[[:space:]]*=(.*)$ ]]; then
      model=${BASH_REMATCH[1]}
    fi
    value_of=
    continue
  fi
  case $arg in
    --) break ;;
    -m | --model) value_of=model ;;
    --model=*) model=${arg#--model=} ;;
    -c | --config) value_of=config ;;
    --config=model=* | --config=model\ * | -cmodel=* | -cmodel\ *)
      [[ $arg =~ model[[:space:]]*=(.*)$ ]] && model=${BASH_REMATCH[1]}
      ;;
    --*) ;;
    -m*) model=${arg#-m} ;;
    app-server | mcp-server) server=1 ;;
  esac
done
if [[ -z $model ]]; then
  config=${CODEX_HOME:-$HOME/.codex}/config.toml
  if [[ -f $config ]]; then
    while IFS= read -r line; do
      [[ $line =~ ^[[:space:]]*\[ ]] && break
      if [[ $line =~ ^[[:space:]]*model[[:space:]]*=(.*)$ ]]; then
        model=${BASH_REMATCH[1]}
        break
      fi
    done <"$config"
  fi
fi
model=${model#"${model%%[![:space:]]*}"}
model=${model%"${model##*[![:space:]]}"}
if [[ $model =~ ^\"([^\"]*)\"|^\'([^\']*)\' ]]; then
  model=${BASH_REMATCH[1]}${BASH_REMATCH[2]}
fi
if [[ -z $server ]]; then
  model_overrides=()
  codex_model_overrides "$model"
  set -- "${model_overrides[@]}" "$@"
fi
