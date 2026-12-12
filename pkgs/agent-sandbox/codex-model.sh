# shellcheck shell=bash
# A launch on a model with its own settings gets them as -c overrides. App servers are left
# alone: their clients pick a model per thread.
# Codex resolves the model as -m, then -c model=, then the --profile's <name>.config.toml,
# then config.toml. Only the first word that isn't an option or an option's value is the
# subcommand.
model=
config_model=
profile=
subcommand=
value_of=
codex_config_override() {
  if [[ $1 =~ ^[[:space:]]*model[[:space:]]*=(.*)$ ]]; then
    config_model=${BASH_REMATCH[1]}
  fi
}
codex_file_model() {
  local line
  file_model=
  [[ -f $1 && -r $1 ]] || return 0
  {
    while IFS= read -r line || [[ -n $line ]]; do
      [[ $line =~ ^[[:space:]]*\[ ]] && break
      if [[ $line =~ ^[[:space:]]*model[[:space:]]*=(.*)$ ]]; then
        file_model=${BASH_REMATCH[1]}
        break
      fi
    done <"$1"
  } 2>/dev/null || :
}
for arg in "$@"; do
  if [[ -n $value_of ]]; then
    case $value_of in
      model) model=$arg ;;
      config) codex_config_override "$arg" ;;
      profile) profile=$arg ;;
    esac
    value_of=
    continue
  fi
  case $arg in
    --) break ;;
    --model | --config | --profile) value_of=${arg#--} ;;
    --model=*) model=${arg#--model=} ;;
    --config=*) codex_config_override "${arg#--config=}" ;;
    --profile=*) profile=${arg#--profile=} ;;
    --image | --sandbox | --ask-for-approval | --cd | --add-dir | --enable | --disable | \
      --remote | --remote-auth-token-env | --env | --local-provider)
      value_of=skip
      ;;
    --*) ;;
    -m) value_of=model ;;
    -c) value_of=config ;;
    -p) value_of=profile ;;
    -[isaC]) value_of=skip ;;
    -m*)
      model=${arg#-m}
      model=${model#=}
      ;;
    -c*)
      value=${arg#-c}
      codex_config_override "${value#=}"
      ;;
    -p*)
      profile=${arg#-p}
      profile=${profile#=}
      ;;
    -*) ;;
    *) [[ -n $subcommand ]] || subcommand=$arg ;;
  esac
done
if [[ -z $model ]]; then
  model=$config_model
fi
codex_home=${CODEX_HOME:-$HOME/.codex}
if [[ -z $model && -n $profile ]]; then
  codex_file_model "$codex_home/$profile.config.toml"
  model=$file_model
fi
if [[ -z $model ]]; then
  codex_file_model "$codex_home/config.toml"
  model=$file_model
fi
model=${model#"${model%%[![:space:]]*}"}
model=${model%"${model##*[![:space:]]}"}
if [[ $model =~ ^\"([^\"]*)\"|^\'([^\']*)\' ]]; then
  model=${BASH_REMATCH[1]}${BASH_REMATCH[2]}
fi
if [[ $subcommand != app-server && $subcommand != mcp-server ]]; then
  model_overrides=()
  codex_model_overrides "$model"
  set -- "${model_overrides[@]}" "$@"
fi
