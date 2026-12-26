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
  streamStores = if cfg.cacheTiers == null then extraStores else [ stores.${cfg.defaultStore} ];
  streamAliases = "${root}/${if cfg.cacheTiers == null then "by-name" else "source-by-name"}";
  scratchCacheStore = lib.optional (cfg.cacheTiers != null) stores.${cfg.cacheTiers.scratch.store};
  creatableStores = lib.filter (path: !lib.elem path (mountedPaths ++ scratchCacheStore)) extraStores;
  executable = lib.getExe pkgs.local-models;
  kleinPython = pkgs.pkgsWithCuda.python3.withPackages (ps: [
    ps.accelerate
    ps.diffusers
    ps.torch
    ps.transformers
  ]);
  kleinGenerate = pkgs.writeText "flux-klein.py" ''
    import argparse
    import os
    from pathlib import Path

    parser = argparse.ArgumentParser(description="Generate an image with FLUX.2 Klein 4B")
    parser.add_argument("prompt")
    parser.add_argument("output", type=Path)
    parser.add_argument("--seed", type=int)
    args = parser.parse_args()

    import torch
    from diffusers import Flux2KleinPipeline

    model = Path(os.environ["MODEL_LOAD_ROOT"]) / "flux.2-klein-4b"
    pipeline = Flux2KleinPipeline.from_pretrained(
        model, torch_dtype=torch.bfloat16, local_files_only=True
    ).to("cuda")
    generator = torch.Generator("cuda").manual_seed(args.seed) if args.seed is not None else None
    image = pipeline(
        prompt=args.prompt, height=1024, width=1024, guidance_scale=1.0,
        num_inference_steps=4, generator=generator
    ).images[0]
    image.save(args.output)
  '';
  fluxKlein = pkgs.writeShellApplication {
    name = "flux-klein";
    text = ''
      if [[ ${"$"}# == 0 || ${"$"}1 == --help || ${"$"}1 == -h ]]; then
        exec ${kleinPython}/bin/python ${kleinGenerate} "$@"
      fi
      export HF_HUB_OFFLINE=1
      exec ${executable} run --root ${lib.escapeShellArg root} flux.2-klein-4b -- \
        ${kleinPython}/bin/python ${kleinGenerate} "$@"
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
      if [[ $# == 0 ]]; then
        echo "Usage: comfyui-local COMMAND [ARGS...]" >&2
        exit 2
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
        media=${lib.escapeShellArg stores.${cfg.defaultStore}}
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
      if [[ $# == 0 ]]; then
        echo "Usage: voice-compose-local COMPOSE_FILE [UP_ARGS...]" >&2
        exit 2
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
  source = builtins.fromJSON (builtins.readFile ../../../pkgs/local-models/catalog.json);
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
      }
      // lib.optionalAttrs (cfg.cacheTiers != null) {
        cacheTiers = lib.mapAttrs (_: tier: lib.filterAttrs (_: value: value != null) tier) cfg.cacheTiers;
      }
      // {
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
    ${executable} split ${sourceCatalog} "$out" \
      --usage-dir ${../../../pkgs/local-models/usage} --root ${lib.escapeShellArg root}
  '';
in
{
  options.services.local-models = {
    autoSync = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Request and start model synchronization on Home Manager activation.";
    };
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
      type = lib.types.nullOr (
        lib.types.attrsOf (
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
              legacyPaths = lib.mkOption {
                type = lib.types.listOf lib.types.str;
                default = [ ];
              };
            };
          }
        )
      );
      default = null;
      description = "Optional scratch and install model cache settings in bytes.";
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
    ]
    ++ lib.optionals (cfg.cacheTiers != null) [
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
    xdg.configFile."local-models/tiered".text = lib.mkIf (cfg.cacheTiers != null) "1\n";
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
        assertion =
          cfg.cacheTiers == null
          || (cfg.storeMounts ? ${cfg.defaultStore} && cfg.cacheTiers.scratch.mountSpec != null);
        message = "Model tiers require expected media and scratch mount identities";
      }
      {
        assertion = !lib.elem root mountedPaths;
        message = "services.local-models.root can't be a mounted store";
      }
    ];
    xdg.configFile."local-models/root".text = root;
    xdg.configFile."local-models/stores".text = lib.concatMapStrings (path: "${path}\n") streamStores;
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
        services.voice.volumes = map (path: bind path path) ([ root ] ++ streamStores) ++ [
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
        ExecStart = "${executable} sync --root ${root}";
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
    systemd.user.sockets.local-models-stage = lib.mkIf (cfg.cacheTiers != null) {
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
    systemd.user.services.local-models-stage = lib.mkIf (cfg.cacheTiers != null) {
      Unit = {
        Description = "Copy requested models to the scratch SSD and evict idle copies";
        Requires = [ "local-models-stage.socket" ];
        After = [ "local-models-stage.socket" ];
        X-SwitchMethod = "keep-old";
      };
      Service = {
        ExecStart = lib.escapeShellArgs (
          [
            executable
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
    systemd.user.services.local-models-rebalance = lib.mkIf (cfg.cacheTiers != null) {
      Unit.Description = "Tidy the model SSD caches, evict idle copies and promote well-used models";
      Service = {
        Type = "oneshot";
        ExecStart = lib.escapeShellArgs (
          [
            executable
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
    systemd.user.timers.local-models-rebalance = lib.mkIf (cfg.cacheTiers != null) {
      Unit.Description = "Rebalance the model SSD caches hourly";
      Timer = {
        OnCalendar = "hourly";
        Persistent = true;
        RandomizedDelaySec = "10m";
      };
      Install.WantedBy = [ "timers.target" ];
    };
    systemd.user.paths.local-models-sync = {
      Unit = {
        Description = "Retain model sync requests made during downloads";
        X-SwitchMethod = "keep-old";
      };
      Path = {
        PathExists = "${root}/.state/pending";
        Unit = "local-models-sync.service";
      };
    };
    home.activation.localModels = lib.hm.dag.entryAfter [ "reloadSystemd" ] ''
      run mkdir -p "$HOME/.config/local-models"
      run chmod 0700 "$HOME/.config/local-models"
      if [ -f "$HOME/.config/local-models/hf-token" ]; then
        run chmod 0600 "$HOME/.config/local-models/hf-token"
      fi
      if ! run mkdir -p ${root}/.state 2>/dev/null; then
        echo "Model root ${root} is unavailable; skipping model synchronization"
      else
        ${lib.optionalString (cfg.cacheTiers != null) ''
          run mkdir -p ${root}/by-name ${root}/source-by-name
        ''}
        for store in ${lib.escapeShellArgs creatableStores}; do
          run mkdir -p "$store" 2>/dev/null || echo "Model store $store is unavailable; its entries stay missing"
        done
        run ln -sfn ${catalog}/catalog.json ${root}/catalog.json
        run ln -sfn ${catalog}/retained.json ${root}/.state/retained.json
        run ln -sfn ${../../../docs/local-models.md} ${root}/README.md
        run ln -sfn ${catalog}/extras ${root}/extras
        ${lib.optionalString cfg.autoSync ''
          run ${executable} request --root ${root}
          # Units have been linked and the user manager reloaded.
          if [ -z "''${DRY_RUN_CMD:-}" ]; then
            ${pkgs.systemd}/bin/systemctl --user start --no-block local-models-sync.path || true
            ${pkgs.systemd}/bin/systemctl --user start --no-block local-models-sync.service || true
            echo "Model synchronization requested; run local-models status or journalctl --user -u local-models-sync"
          fi
        ''}
      fi
    '';
  };
}
