{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.local-models;
  inherit (cfg) root stores;
  storePaths = lib.unique (lib.attrValues stores);
  extraStores = lib.filter (path: path != root) storePaths;
  mountedPaths = map (name: stores.${name}) cfg.mountedStores;
  mediaStore = stores.${cfg.defaultStore};
  streamAliases = "${root}/source-by-name";
  scratchCacheStore = stores.${cfg.cacheTiers.scratch.store};
  creatableStores = lib.filter (
    path: !lib.elem path (mountedPaths ++ [ scratchCacheStore ])
  ) extraStores;
  executable = lib.getExe pkgs.local-models;
  storeEngine = lib.getExe pkgs.local-models-engine;
  kleinPython = pkgs.pkgsWithCuda.python3.withPackages (ps: [
    ps.accelerate
    ps.diffusers
    ps.torch
    ps.transformers
  ]);
  kleinGenerate = ./flux-klein.py;
  kleinLease = pkgs.writeShellScript "flux-klein-lease" ''
    unset FLUX_KLEIN_LEASE
    export HF_HUB_OFFLINE=1
    exec ${executable} run --root ${lib.escapeShellArg root} flux.2-klein-4b -- \
      ${kleinPython}/bin/python ${kleinGenerate} "$@"
  '';
  fluxKlein = pkgs.writeShellApplication {
    name = "flux-klein";
    text = ''
      export FLUX_KLEIN_LEASE=${kleinLease}
      exec ${kleinPython}/bin/python ${kleinGenerate} "$@"
    '';
  };
  comfyConfig = ''
    shared_models:
      base_path: @model-root@
      loras: |
        ltx-pixel-upscaler
        voice-nefer-adapter/adapter
      diffusion_models: h3
      text_encoders: h3
      vae: h3
      latent_upscale_models: h3
  '';
  comfyLoad = pkgs.writeShellApplication {
    name = "comfyui-model-load";
    runtimeInputs = [ pkgs.gnused ];
    text = ''
      config=$MODEL_LOAD_ROOT/comfyui.yaml
      sed "s|@model-root@|$MODEL_LOAD_ROOT|g" ${pkgs.writeText "comfyui-model-paths.yaml" comfyConfig} >"$config"
      exec "$@" --extra-model-paths-config "$config"
    '';
  };
  comfyLaunch = pkgs.writeShellApplication {
    name = "comfyui-local";
    text = ''
      case ''${1:-} in
        -h | --help)
          echo 'Usage: comfyui-local COMMAND [ARGS...]'
          echo
          echo 'Runs ComfyUI with the local models it needs leased and passes it their paths.'
          echo 'Example: comfyui-local python main.py --listen 127.0.0.1'
          exit
          ;;
        "" | -*)
          echo "comfyui-local: give the command that starts ComfyUI; see comfyui-local --help" >&2
          exit 2
          ;;
      esac
      if ! type -P "$1" >/dev/null; then
        echo "comfyui-local: no such command: $1" >&2
        exit 1
      fi
      exec ${executable} run --root ${lib.escapeShellArg root} h3 ltx-pixel-upscaler voice-nefer-adapter -- ${lib.getExe comfyLoad} "$@"
    '';
  };
  voiceComposeLoad = pkgs.writeShellApplication {
    name = "voice-compose-model-load";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.jq
    ];
    text = ''
      compose=$1
      shift
      models=$(realpath -- "$MODEL_LOAD_ROOT/voices")
      binds=("$models" /models)
      if [[ $models == "$MODEL_ROOT"/views/* ]]; then
        media=${lib.escapeShellArg mediaStore}
        binds+=("$MODEL_ROOT" "$MODEL_ROOT" "$media" "$media")
      fi
      override=$MODEL_LOAD_ROOT/voice-compose.json
      jq -n --args '
        {services:{voice:{volumes:[$ARGS.positional | range(0;length;2) as $i |
         {type:"bind",source:.[$i],target:.[$i+1],read_only:true,bind:{create_host_path:false}}]}}}
      ' "''${binds[@]}" >"$override"
      exec docker compose -f "$compose" -f "$override" up "$@"
    '';
  };
  voiceComposeLaunch = pkgs.writeShellApplication {
    name = "voice-compose-local";
    text = ''
      case ''${1:-} in
        -h | --help)
          echo 'Usage: voice-compose-local COMPOSE_FILE [UP_ARGS...]'
          echo
          echo "Runs the Compose file's voice service with the local voices leased and mounted at /models."
          echo 'Example: voice-compose-local compose.yaml --build'
          exit
          ;;
        "" | -?*)
          echo "voice-compose-local: give a COMPOSE_FILE first; see voice-compose-local --help" >&2
          exit 2
          ;;
      esac
      if [[ $1 != - && ! -f $1 ]]; then
        echo "voice-compose-local: no such file: $1" >&2
        exit 1
      fi
      compose=$1
      shift
      for arg in "$@"; do
        case $arg in
          --detach*|-d|-d?*|--wait|--wait=*) echo "voice-compose-local requires an attached Compose session" >&2; exit 2 ;;
        esac
      done
      exec ${executable} run --root ${lib.escapeShellArg root} voices -- ${lib.getExe voiceComposeLoad} "$compose" "$@"
    '';
  };
  source = builtins.fromJSON (builtins.readFile ../../../pkgs/services/local-models/catalog.json);
  packaged = model: {
    enabled = true;
    kind = "checkpoint";
    compatibility = "consumer-evidenced";
    loader = "realesrgan-ncnn-vulkan -m MODEL_ROOT/by-name/ALIAS -n ${model}";
    dependencies = [ ];
    files =
      map
        (suffix: {
          target = "${model}.${suffix}";
          storePath = "${pkgs.realesrgan-ncnn-vulkan}/share/models/${model}.${suffix}";
        })
        [
          "bin"
          "param"
        ];
  };
  sourceCatalog = pkgs.writeText "local-models-source.json" (
    builtins.toJSON (
      source
      // {
        inherit stores;
        inherit (cfg) defaultStore mountedStores storeMounts;
        cacheTiers = lib.mapAttrs (_: tier: lib.filterAttrs (_: value: value != null) tier) cfg.cacheTiers;
        storeReserves = lib.mapAttrs (_: gib: gib * 1024 * 1024 * 1024) cfg.storeReserves;
        importCaches = [
          "${config.home.homeDirectory}/.cache/huggingface/hub"
          "${config.xdg.dataHome}/agent-sandbox/home/.cache/huggingface/hub"
        ];
        entries = source.entries // {
          realesrgan-x4plus = packaged "realesrgan-x4plus";
          realesrgan-x4plus-anime = packaged "realesrgan-x4plus-anime";
        };
      }
    )
  );
  # Disabled entries leave the consumer catalog; their files are only retained.
  catalog = pkgs.runCommand "local-models-catalog" { } ''
    ${storeEngine} split ${sourceCatalog} "$out" \
      --usage-dir ${../../../pkgs/services/local-models/usage} --root ${lib.escapeShellArg root}
  '';
in
{
  options.services.local-models = {
    root = lib.mkOption {
      type = lib.types.str;
      default = "${config.xdg.dataHome}/models";
      description = "Directory holding the catalog, readiness, views and by-name aliases. Activation skips it while it can't be created.";
    };
    stores = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default.main = root;
      description = "Weight stores by name, each an absolute directory holding `huggingface/` and `files/`. A catalog entry's `store` picks one; views under the root link into it.";
    };
    defaultStore = lib.mkOption {
      type = lib.types.str;
      default = "main";
      description = "Store for catalog entries without a `store` field.";
    };
    cacheTiers = lib.mkOption {
      type = lib.types.attrsOf (
        lib.types.submodule {
          options = {
            store = lib.mkOption { type = lib.types.str; };
            maxBytes = lib.mkOption { type = lib.types.ints.positive; };
            modelBelowBytes = lib.mkOption { type = lib.types.ints.positive; };
            freeBytes = lib.mkOption { type = lib.types.ints.unsigned; };
            mount = lib.mkOption { type = lib.types.str; };
            mountSpec = lib.mkOption {
              type = lib.types.nullOr (
                lib.types.submodule {
                  options = {
                    types = lib.mkOption { type = lib.types.listOf lib.types.str; };
                    source = lib.mkOption { type = lib.types.str; };
                  };
                }
              );
              default = null;
            };
          };
        }
      );
      description = "Scratch and install model cache settings in bytes.";
    };
    evictIdleDays = lib.mkOption {
      type = lib.types.nullOr lib.types.ints.positive;
      default = null;
      description = "Remove unpinned SSD cache copies nobody has loaded for this many days. Null keeps them until space is needed.";
    };
    mountedStores = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      description = "Stores that are mount points of another filesystem, such as an NFS share. Sync never creates them and treats them as unavailable unless that filesystem is mounted.";
    };
    storeMounts = lib.mkOption {
      type = lib.types.attrsOf (
        lib.types.submodule {
          options = {
            types = lib.mkOption { type = lib.types.listOf lib.types.str; };
            source = lib.mkOption { type = lib.types.str; };
          };
        }
      );
      default = { };
      description = "Expected filesystem types and sources for mounted model stores.";
    };
    storeReserves = lib.mkOption {
      type = lib.types.attrsOf lib.types.ints.unsigned;
      default = { };
      description = "Free space in GiB that downloads and imports must leave on a store's filesystem, beyond the usual 2 GiB.";
    };
  };
  config = {
    home.packages = [
      pkgs.local-models
      pkgs.qwen-prompt
      comfyLaunch
      fluxKlein
      voiceComposeLaunch
    ];
    home.sessionVariables = {
      MODEL_ROOT = root;
      HF_HUB_CACHE = "${root}/huggingface";
      IMG2VIDEO_MODELS = "${streamAliases}/img2video";
      SAM = "${streamAliases}/sam3.1";
    };
    xdg.configFile."local-models/tiered".text = "1\n";
    assertions = [
      {
        assertion = stores ? ${cfg.defaultStore};
        message = "services.local-models.defaultStore must name one of services.local-models.stores";
      }
      {
        assertion = lib.all (lib.hasPrefix "/") storePaths;
        message = "services.local-models.stores must be absolute paths";
      }
      {
        assertion = lib.all (name: stores ? ${name}) (
          cfg.mountedStores ++ lib.attrNames cfg.storeReserves ++ lib.attrNames cfg.storeMounts
        );
        message = "services.local-models.mountedStores and storeReserves must name stores";
      }
      {
        assertion = cfg.storeMounts ? ${cfg.defaultStore} && cfg.cacheTiers.scratch.mountSpec != null;
        message = "Model tiers require expected media and scratch mount identities";
      }
      {
        assertion = !lib.elem root mountedPaths;
        message = "services.local-models.root can't be a mounted store";
      }
    ];
    xdg.configFile."local-models/root".text = root;
    xdg.configFile."local-models/stores".text = "${mediaStore}\n";
    xdg.configFile."local-models/mounted-stores".text = lib.concatMapStrings (
      path: "${path}\n"
    ) mountedPaths;
    home.file.".config/local-models/voice-compose.yaml".text =
      let
        bind = source: target: {
          type = "bind";
          inherit source target;
          read_only = true;
          bind.create_host_path = false;
        };
      in
      builtins.toJSON {
        services.voice.volumes =
          map (path: bind path path) [
            root
            mediaStore
          ]
          ++ [
            (bind "${streamAliases}/voices" "/models")
          ];
      };
    home.file.".config/local-models/comfyui.yaml".text =
      lib.replaceStrings [ "@model-root@" ] [ streamAliases ]
        comfyConfig;
    systemd.user.services.local-models-sync = {
      Unit = {
        Description = "Reconcile pinned host model files";
        X-SwitchMethod = "keep-old";
        StartLimitIntervalSec = 0;
      };
      Service = {
        Type = "oneshot";
        ExecStart = "${storeEngine} sync --root ${root}";
        LoadCredential = "hf-token:%h/.config/local-models/hf-token";
        # A non-secret fallback makes an absent source nonfatal (systemd.exec).
        SetCredential = "hf-token:unconfigured";
        Environment = [ "MODEL_ROOT=${root}" ];
        # A bad deployment is logged as failed after sync consumes its request.
        # Only a stalled transfer (exit 75) retries without a new request.
        RestartForceExitStatus = 75;
        RestartSec = 60;
        UnsetEnvironment = [
          "HF_TOKEN"
          "HF_TOKEN_PATH"
        ];
        TimeoutStartSec = "infinity";
        UMask = "0022";
        NoNewPrivileges = true;
      };
    };
    # Sandboxes mount only this socket's directory, read-only; the service identifies each
    # caller from the connection and limits what it can make the host copy or count.
    systemd.user.sockets.local-models-stage = {
      Unit.Description = "Model staging requests from sandboxes";
      Socket = {
        ListenStream = "%t/local-models/stage.sock";
        SocketMode = "0600";
        DirectoryMode = "0700";
        RemoveOnStop = true;
        Backlog = 64;
      };
      Install.WantedBy = [ "sockets.target" ];
    };
    systemd.user.services.local-models-stage = {
      Unit = {
        Description = "Copy requested models to the scratch SSD and evict idle copies";
        Requires = [ "local-models-stage.socket" ];
        After = [ "local-models-stage.socket" ];
        X-SwitchMethod = "keep-old";
      };
      Service = {
        ExecStart = lib.escapeShellArgs (
          [
            storeEngine
            "stage-service"
            "--root"
            root
          ]
          ++ lib.optionals (cfg.evictIdleDays != null) [
            "--idle-days"
            (toString cfg.evictIdleDays)
          ]
        );
        Environment = [ "MODEL_ROOT=${root}" ];
        Restart = "on-failure";
        RestartSec = 10;
        UMask = "0022";
        NoNewPrivileges = true;
      };
    };
    systemd.user.services.local-models-rebalance = {
      Unit.Description = "Tidy the model SSD caches, evict idle copies and promote well-used models";
      Service = {
        Type = "oneshot";
        ExecStart = lib.escapeShellArgs (
          [
            storeEngine
            "rebalance"
            "--root"
            root
          ]
          ++ lib.optionals (cfg.evictIdleDays != null) [
            "--idle-days"
            (toString cfg.evictIdleDays)
          ]
        );
        Environment = [ "MODEL_ROOT=${root}" ];
        TimeoutStartSec = "infinity";
        UMask = "0022";
        NoNewPrivileges = true;
      };
    };
    systemd.user.timers.local-models-rebalance = {
      Unit.Description = "Rebalance the model SSD caches hourly";
      Timer = {
        OnCalendar = "hourly";
        Persistent = true;
        RandomizedDelaySec = "10m";
      };
      Install.WantedBy = [ "timers.target" ];
    };
    home.activation.localModels = lib.hm.dag.entryAfter [ "reloadSystemd" ] ''
      run mkdir -p "$HOME/.config/local-models"
      run chmod 0700 "$HOME/.config/local-models"
      if [ -f "$HOME/.config/local-models/hf-token" ]; then
        run chmod 0600 "$HOME/.config/local-models/hf-token"
      fi
      if ! run mkdir -p ${root}/.state 2>/dev/null; then
        echo "Model root ${root} is unavailable; skipping the model catalog"
      else
        run mkdir -p ${root}/by-name ${root}/source-by-name
        for store in ${lib.escapeShellArgs creatableStores}; do
          run mkdir -p "$store" 2>/dev/null || echo "Model store $store is unavailable; its entries stay missing"
        done
        run ln -sfn ${catalog}/catalog.json ${root}/catalog.json
        run ln -sfn ${catalog}/retained.json ${root}/.state/retained.json
        run ln -sfn ${../../../docs/local-models.md} ${root}/README.md
        run ln -sfn ${catalog}/extras ${root}/extras
      fi
    '';
  };
}
