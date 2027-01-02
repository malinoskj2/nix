{
  agent-mail,
  agent-memory,
  agent-github,
  agent-job,
  agent-timings,
  agent-vault,
  agent-colab,
  agent-fal,
  dev-bin,
  dev-bin-broker,
  media-inspect,
  antigravity-cli,
  at-spi2-core,
  bacon,
  bashInteractive,
  binutils,
  bzip2,
  bat,
  bc,
  betterleaks-push-gate,
  blood,
  blood-kit,
  btop,
  bubblewrap,
  buildEnv,
  cacert,
  callPackage,
  cargo,
  cargo-audit,
  cargo-deny,
  cargo-nextest,
  chromium,
  google-chrome,
  clang,
  claude-code,
  clippy,
  codex,
  codex-model-overrides,
  coreutils,
  curl,
  dbus,
  dejavu_fonts,
  diffutils,
  dig,
  docker,
  docker-buildx,
  docker-client,
  docker-compose,
  dockerTools,
  emptyDirectory,
  envsubst,
  eza,
  fd,
  ffmpeg,
  file,
  findutils,
  fontconfig,
  foot,
  gawk,
  gcc,
  getent,
  gflow-cli,
  git,
  git-lfs,
  git-open-branch,
  glib,
  glibc,
  glibcLocales,
  gnugrep,
  formats,
  gnumake,
  gnupg,
  gnused,
  gnutar,
  goose,
  grok-build,
  gobject-introspection,
  grim,
  frame-interpolation,
  h1-reports,
  host-switch,
  game-stream,
  gzip,
  htop-vim-navigation,
  hyprland,
  iets,
  iets-classic,
  imagemagick,
  inotify-tools,
  iproute2,
  item-close,
  jq,
  killall,
  ktx-tools,
  last30days,
  reddit-answers,
  reddit-read,
  tiktok-search,
  less,
  lib,
  liberation_ttf,
  libffi,
  libnotify,
  libva-utils,
  linkFarm,
  lldb,
  lua5_4,
  local-models,
  lshw,
  makeFontsConf,
  makeWrapper,
  man-db,
  markdown-to-pdf,
  mcp-lazy,
  media-gallery,
  media-transcribe,
  qwen-prompt,
  codex-image,
  council,
  mediainfo,
  mold,
  mpv,
  mpvpaper,
  neovim,
  nil,
  nix-ld,
  nixfmt,
  nmap,
  nodejs,
  nssTools,
  openssh,
  openssl,
  orca-ade,
  p7zip,
  path,
  pandoc,
  pciutils,
  pipewire,
  pkg-config,
  pkgsWithCuda,
  pnpm,
  playwright-browsers,
  playwright-mcp,
  playwright-test,
  postgresql,
  procps,
  pulseaudio,
  signup-browser,
  python3,
  redis,
  re-toolkit,
  replaceVars,
  ripgrep,
  runCommand,
  runCommandCC,
  rust-analyzer,
  rust-lints,
  rustc,
  rustfmt,
  sandbox-runner,
  sandbox-video,
  sbox-tools,
  sculta-engines,
  soulseek-rs,
  safe-git,
  sccache,
  socat,
  sops,
  sqlite,
  source2viewer-cli,
  stdenv,
  strace,
  ssh-to-age,
  sway,
  swaybg,
  symlinkJoin,
  systemd,
  tealdeer,
  tmux,
  tokei,
  tree,
  ts-lints,
  tzdata,
  unrar,
  unreal-sandbox,
  unzip,
  usbutils,
  uv,
  util-linux,
  venice-e2ee,
  vim,
  vulkan-tools,
  wayvnc,
  wget,
  which,
  whois,
  wireplumber,
  wl-clipboard,
  wlrctl,
  worktree-closeout,
  writeShellApplication,
  writeShellScriptBin,
  writeText,
  wtype,
  xwayland,
  xz,
  zlib,
  youtube-captions,
  youtube-shorts,
  yt-dlp,
  zip,
  zoxide,
  zsh,
  # "home" is the desktop's sandbox. "work" is the work Mac VM's: Claude and Codex only, without
  # the GPU, Steam, Unreal, local models, 3D and research tooling, and buildable on aarch64.
  variant ? "home",
}:

assert lib.assertOneOf "agent-sandbox variant" variant [
  "home"
  "work"
];

let
  full = variant == "home";
  artcraft = callPackage ./artcraft.nix { };
  dory = import ../../services/dory2/settings.nix;
  inherit (stdenv.hostPlatform) isx86_64;
  dynamicLinker = baseNameOf stdenv.cc.bintools.dynamicLinker;
  # Where an FHS distribution keeps the loader prebuilt binaries name.
  fhsLoader = if isx86_64 then "lib64/${dynamicLinker}" else "lib/${dynamicLinker}";
  nodeTools = callPackage ./node/package.nix { };
  sandboxLibrary = blood-kit.buildLibrary {
    pname = "sandbox";
    directory = ./tools/sandbox;
    description = "What the Blood tools of the agent sandbox share";
  };
  bloodTool =
    args:
    blood-kit.buildTool (
      {
        directory = ./tools + "/${args.pname}";
        libraries = [ sandboxLibrary ];
      }
      // args
    );
  # A tool without its wrapper, whose PATH would hide the tests' stand-ins and whose environment can
  # hold the whole image.
  bareTool =
    pname:
    bloodTool {
      inherit pname;
      description = "${pname} for its tests";
    };
  unwrapped = pname: lib.getExe (bareTool pname);
  unrealMcp = import ./unreal-mcp.nix;
  mcpClients = import ../../mcp/agent-mcp-clients.nix { inherit lib; };
  mcpServers =
    lib.mapAttrs
      (_: command: {
        inherit command;
        programs = [
          "claude"
          "opencode"
        ];
      })
      {
        signup = lazySignupMcp;
        playwright = lazyPlaywrightMcp;
      }
    // (callPackage ../../mcp/web-mcp/settings.nix { }).mcpServers
    // lib.optionalAttrs full (
      lib.mergeAttrsList [
        artcraft.stdio
        (callPackage ../../mcp/arxiv-mcp-server/settings.nix { }).mcpServers
        (callPackage ../../mcp/gflow-cli/settings.nix { }).mcpServers
        (callPackage ../../mcp/laravel-boost-mcp/settings.nix { }).mcpServers
        (callPackage ../../mcp/mcp-nixos/settings.nix { }).mcpServers
        (callPackage ../../vendor/re-toolkit/mcp.nix { codexEnvVars = [ "REA_BROWSER_NO_SANDBOX" ]; })
        .mcpServers
        (callPackage ../../mcp/sculta-engines/mcp.nix { }).mcpServers
      ]
    );
  # CUDA builds enable Cycles' CUDA and OptiX devices.
  blender' = pkgsWithCuda.blender;

  # Chromium's setuid and user-namespace sandboxes can't start inside the container.
  chromium' = chromium.override { commandLineArgs = "--no-sandbox --test-type"; };
  signupChrome = writeShellScriptBin "google-chrome-stable" ''
    exec ${lib.getExe google-chrome} --no-sandbox --disable-dev-shm-usage "$@"
  '';

  # Playwright's headless shell always renders with SwiftShader. Its "chromium" channel runs the
  # full browser in new headless mode, which renders on the GPU through ANGLE's Vulkan backend,
  # display or not.
  chromiumGpuArgs = [
    "--use-angle=vulkan"
    "--ignore-gpu-blocklist"
  ];

  browserGpuProbe = writeShellApplication {
    name = "browser-gpu-probe";
    runtimeInputs = [
      gnugrep
      vulkan-tools
    ];
    text = builtins.readFile ./playwright/browser-gpu-probe.sh;
  };

  sandboxPlaywright = runCommand "sandbox-playwright" { } ''
    install -Dm644 ${
      replaceVars ./playwright/sandbox-playwright.js {
        probe = lib.getExe browserGpuProbe;
        gpuArgs = builtins.toJSON chromiumGpuArgs;
      }
    } $out/lib/node_modules/sandbox-playwright/index.js
  '';

  playwrightNodePath = "${sandboxPlaywright}/lib/node_modules:${playwright-test}/lib/node_modules";
  inherit (playwright-browsers) gstPluginSystemPath;

  playwright = symlinkJoin {
    name = "playwright-test-sandbox";
    paths = [ playwright-test ];
    nativeBuildInputs = [ makeWrapper ];
    postBuild = ''
      wrapProgram $out/bin/playwright \
        --set-default PLAYWRIGHT_BROWSERS_PATH ${playwright-browsers} \
        --set-default GST_PLUGIN_SYSTEM_PATH_1_0 ${gstPluginSystemPath} \
        --prefix NODE_PATH : ${sandboxPlaywright}/lib/node_modules
    '';
  };

  playwrightMcpConfig =
    args:
    writeText "playwright-mcp.json" (
      builtins.toJSON {
        # Its default persistent profile goes under the read-only browsers path.
        browser.isolated = true;
        browser.launchOptions = {
          channel = "chromium";
          inherit args;
        };
      }
    );

  playwrightMcp = writeShellApplication {
    name = "playwright-mcp";
    runtimeInputs = [ browserGpuProbe ];
    runtimeEnv = {
      # nixpkgs' wrapper sets its own browsers path, which lacks the GStreamer and ffmpeg fixes.
      SANDBOX_PLAYWRIGHT_MCP = lib.getExe (
        playwright-mcp.override (old: {
          playwright-driver = old.playwright-driver // {
            browsers = playwright-browsers;
          };
        })
      );
      SANDBOX_PLAYWRIGHT_MCP_GPU_CONFIG = playwrightMcpConfig chromiumGpuArgs;
      SANDBOX_PLAYWRIGHT_MCP_CPU_CONFIG = playwrightMcpConfig [ ];
    };
    text = builtins.readFile ./playwright/playwright-mcp.sh;
  };

  lazyPlaywrightMcp = lib.getExe (
    mcp-lazy.wrap {
      name = "playwright-mcp";
      command = lib.getExe playwrightMcp;
      args = [
        "--output-dir"
        "/tmp/playwright-mcp"
      ];
    }
  );

  signupMcp = signup-browser.override { chrome = signupChrome; };

  lazySignupMcp = lib.getExe (
    mcp-lazy.wrap {
      name = "signup-mcp";
      command = lib.getExe signupMcp;
    }
  );

  claudePlugin =
    let
      manifest = writeText "plugin.json" (builtins.toJSON { name = "agent-sandbox"; });
      mcp = writeText "mcp.json" (
        builtins.toJSON {
          mcpServers =
            mcpClients.claude mcpServers
            // lib.optionalAttrs full {
              # Quiet and lazy: the editor's server is usually not running.
              unreal-mcp = {
                command = lib.getExe mcpLazyHttp;
                args = [
                  "--name"
                  "unreal-mcp"
                  "--url"
                  unrealMcp.url
                ];
              };
            };
        }
      );
    in
    runCommand "agent-sandbox-plugin" { } ''
      install -Dm644 ${manifest} $out/.claude-plugin/plugin.json
      install -Dm644 ${mcp} $out/.mcp.json
    '';

  # Orca's relay installs its Claude hooks here rather than in the Nix-managed ~/.claude/settings.json.
  claude = writeShellScriptBin "claude" ''
    settings=''${AGENT_SANDBOX_CLAUDE_SETTINGS:-$HOME/.orca/agent-hooks/claude-settings.json}
    if [[ -f $settings ]]; then
      set -- --settings "$settings" "$@"
    fi
    # Child worktrees host short-lived workers, so the 1-hour cache writes would rarely pay off.
    if [[ -n ''${ORCA_AGENT_SESSION_ID:-}''${ORCA_TERMINAL_HANDLE:-}''${ORCA_PANE_KEY:-} ]] &&
      parent=$(${lib.getExe' coreutils "timeout"} 3 ${lib.getExe orcaCli} worktree current --json 2>/dev/null |
        ${lib.getExe jq} -r '.result.worktree.parentWorktreeId // empty' 2>/dev/null) &&
      [[ -n $parent ]]; then
      set -- --settings '{"promptCacheTtl":"5m"}' "$@"
    fi
    exec ${lib.getExe claude-code} --plugin-dir ${claudePlugin} "$@"
  '';

  # The system config outranks the host's ~/.config/opencode/opencode.json mounted under it.
  opencodeSystemConfig = writeText "opencode.json" (
    builtins.toJSON {
      "$schema" = "https://opencode.ai/config.json";
      instructions = [ "${instructions}" ];
      # The container provides isolation, as with the other agents' permission bypasses.
      permissions = [
        {
          action = "*";
          resource = "*";
          effect = "allow";
        }
        # The wildcard would override the host's denial and Plan's built-in rule.
        {
          action = "opencode_api";
          resource = "*";
          effect = "deny";
        }
      ];
      # Never the real key: the egress proxy replaces this header for api.venice.ai. Work has no
      # local provider, so with Venice an unchosen model would be a paid one.
      providers = lib.optionalAttrs full {
        venice.settings.apiKey = "agent-egress-placeholder";
        venice-e2ee.settings.apiKey = "agent-egress-placeholder";
        inherit (dory.opencode.providers) local-dory;
      };
      mcp.servers = {
        unreal-mcp = {
          type = "remote";
          disabled = true;
          inherit (unrealMcp) url;
          oauth = false;
          timeout.execution = 120000;
        };
      }
      // mcpClients.opencode (mcpServers // artcraft.stdio);
    }
  );

  # The sandbox seeds its own writable Codex config once, so project trust persists but later host
  # changes never reach it. MCP servers go in as -c overrides, which apply on every launch.
  codexMcpOverrides = lib.optionals full (
    lib.concatLists (
      lib.mapAttrsToList (
        server: settings:
        lib.concatLists (
          lib.mapAttrsToList (name: value: [
            "-c"
            "mcp_servers.${server}.${name}=${builtins.toJSON value}"
          ]) settings
        )
      ) (mcpClients.codex mcpServers)
    )
  );

  codexModelText = (import ./codex-model-config.nix { inherit lib; }).wrapperText {
    inherit codex-model-overrides writeText;
  };

  # Also read by the accounts and participation runs whose config.toml Nix doesn't write.
  codexSystemConfig = (formats.toml { }).generate "codex-config.toml" (
    import ./codex-telemetry-off.nix
  );

  codex' = writeShellApplication {
    name = "codex";
    # The container provides isolation. Set this before app-server startup checks, too.
    text = ''
      CODEX=${lib.getExe codex}
      accountConfig=''${CODEX_HOME:-$HOME/.codex}/config.toml
      # Orca can mount an explicitly selected host account. Leave its files alone
      # and clear the unreachable endpoint from Codex's effective config.
      if [[ -f $accountConfig ]] && ${lib.getExe gnugrep} -Fq 'http://127.0.0.1:7781/mcp' "$accountConfig"; then
        set -- -c 'mcp_servers.discord-context.enabled=false' -c 'mcp_servers.discord-context.url=""' "$@"
      fi
      set -- --no-alt-screen \
        -c 'sandbox_mode="danger-full-access"' -c 'approval_policy="never"' \
        ${lib.escapeShellArgs codexMcpOverrides} "$@"
    ''
    + codexModelText
    + builtins.readFile ./codex-tui-log.sh
    + builtins.readFile ./codex.sh;
  };

  # The desktop CLI reaches the runtime through the launcher's Orca relay, which
  # the sandbox's own Orca profile names. The Electron app itself is never started here.
  orcaCli = writeShellScriptBin "orca-ide" ''
    exec ${lib.getExe orca-ade} "$@"
  '';

  orcaCurl = writeShellApplication {
    name = "curl";
    runtimeEnv.AGENT_SANDBOX_REAL_CURL = lib.getExe curl;
    text = builtins.readFile ./orca-curl.sh;
  };

  pythonScript =
    name: python: script:
    writeShellScriptBin name ''
      exec ${lib.getExe python} ${script} "$@"
    '';

  hookProxy = writeShellScriptBin "agent-sandbox-hook-proxy" ''
    exec ${lib.getExe nodejs} -- ${nodeTools}/lib/agent-sandbox/dist/hook-proxy.js "$@"
  '';
  mcpLazyHttp = writeShellScriptBin "agent-sandbox-mcp-lazy-http" ''
    exec ${lib.getExe nodejs} -- ${nodeTools}/lib/agent-sandbox/dist/mcp-lazy-http.js "$@"
  '';
  orcaRelay = writeShellScriptBin "agent-sandbox-orca-relay" ''
    exec ${lib.getExe nodejs} --disable-warning=ExperimentalWarning -- ${nodeTools}/lib/agent-sandbox/dist/orca-relay.js "$@"
  '';
  prepareOrcaHooks = pythonScript "agent-sandbox-prepare-orca-hooks" python3 ./prepare-orca-hooks.py;

  egressProxy = "http://127.0.0.1:3128";
  # AGENT_SANDBOX_EGRESS is 1 on the internal network, where the proxy is the only way out, and
  # direct on a Steam sandbox's own bridge.
  egressEnvFile =
    name: mode:
    writeText name (
      lib.concatStrings (
        lib.mapAttrsToList (name: value: "${name}=${value}\n") (
          lib.genAttrs [ "HTTP_PROXY" "HTTPS_PROXY" "ALL_PROXY" "http_proxy" "https_proxy" "all_proxy" ] (
            _: egressProxy
          )
          # Docker's bridge pool: siblings and stacks are reached directly on their internal networks.
          // lib.genAttrs [ "NO_PROXY" "no_proxy" ] (_: "localhost,127.0.0.1,::1,172.16.0.0/12")
          # Tools differ in which variable they read, and NIX_SSL_CERT_FILE overrides SSL_CERT_FILE.
          // lib.genAttrs [
            "SSL_CERT_FILE"
            "NIX_SSL_CERT_FILE"
            "CURL_CA_BUNDLE"
            "REQUESTS_CA_BUNDLE"
            "GIT_SSL_CAINFO"
            "CARGO_HTTP_CAINFO"
            "PIP_CERT"
            "CODEX_CA_CERTIFICATE"
          ] (_: "/run/agent-egress/ca-bundle.crt")
          // {
            NODE_EXTRA_CA_CERTS = "/run/agent-egress/ca.pem";
            NODE_USE_ENV_PROXY = "1";
            AGENT_SANDBOX_EGRESS = mode;
            AGENT_FAL_SOCKET = "/run/agent-fal/fal.sock";
            AGENT_COLAB_SOCKET = "/run/agent-colab-broker/colab.sock";
            AGENT_MAIL_SOCKET = "/run/agent-mail/mail.sock";
            AGENT_GITHUB_SOCKET = "/run/agent-github/gh.sock";
          }
        )
      )
    );
  egressEnv = egressEnvFile "agent-sandbox-egress.env" "1";
  egressDirectEnv = egressEnvFile "agent-sandbox-egress-direct.env" "direct";

  runner = writeShellScriptBin "agent-sandbox-runner" ''
    export PATH=${
      lib.makeBinPath [
        bzip2
        coreutils
        getent
        xz
      ]
    }:"$PATH"
    exec ${lib.getExe nodejs} -- ${nodeTools}/lib/agent-sandbox/dist/runner.js \
      --docker ${lib.getExe docker-client} \
      --socat ${lib.getExe socat} \
      --compose ${lib.getExe docker-compose} \
      --buildx ${docker-buildx}/libexec/docker/cli-plugins/docker-buildx "$@"
  '';

  nvdecCheck = writeShellApplication {
    name = "nvdec-check";
    text = builtins.readFile ./nvdec-check.sh;
  };
  sandboxSmoke = bloodTool {
    pname = "sandbox-smoke";
    description = "Check an agent sandbox from end to end";
    runtimeEnv = {
      SANDBOX_SMOKE_BROWSERS = "${./smoke/browsers.js}";
      SANDBOX_SMOKE_MCP = "${./smoke/mcp.js}";
      SANDBOX_PLAYWRIGHT_MCP = lib.getExe playwrightMcp;
    };
  };

  # util-linux's kill, more and others collide with coreutils and procps.
  utilLinuxTools = runCommand "util-linux-tools" { } ''
    mkdir -p $out/bin
    for tool in column findmnt flock getopt ionice logger lscpu lsblk nsenter script setsid taskset \
      unshare uuidgen; do
      ln -s ${util-linux.bin}/bin/$tool $out/bin/$tool
    done
  '';

  # Tohru's Lua tests call the versioned name, as Debian installs it.
  lua = symlinkJoin {
    name = "lua-5.4-sandbox";
    paths = [ lua5_4 ];
    postBuild = "ln -s lua $out/bin/lua5.4";
  };

  # Prebuilt programs, uv's Python and the wheels it loads find their libraries through nix-ld:
  # a general set, then the Unreal editor's.
  nixLdLibraryPath =
    lib.makeLibraryPath [
      bzip2
      curl
      libffi
      openssl
      sqlite
      stdenv.cc.cc
      xz
      zlib
    ]
    # The Unreal editor's set is general GUI libraries (Mesa, Vulkan, X11, Wayland), so the work
    # variant keeps it without the editor.
    + ":${unreal-sandbox.libraryPath}";
  sandboxSteamPython = python3.withPackages (ps: [ ps.vdf ]);
  sandboxSteam = pythonScript "sandbox-steam" sandboxSteamPython ./sandbox-steam.py;
  sandboxSteamGame = runCommandCC "sandbox-steam-game" { buildInputs = [ glibc.static ]; } ''
    mkdir -p $out/bin
    $CC -static -O2 -Wall -Wextra -Werror ${./sandbox-steam-game.c} -o $out/bin/sandbox-steam-game
  '';
  codexServerEntrypoint = writeShellApplication {
    name = "agent-sandbox-codex-server-entrypoint";
    runtimeInputs = [
      jq
      socat
    ];
    runtimeEnv.CODEX = lib.getExe codex;
    text = builtins.readFile ./codex-server-entrypoint.sh;
  };

  # Our Sway parent advertises xdg_wm_base 5. Clamp Aquamarine's requested version to the
  # advertised one so the desktop's pinned Hyprland can nest.
  hyprland' = hyprland.override (old: {
    aquamarine = old.aquamarine.overrideAttrs (aquamarine: {
      patches = (aquamarine.patches or [ ]) ++ [ ./aquamarine-nested.patch ];
    });
  });

  nestedHyprland = writeShellApplication {
    name = "agent-sandbox-nested-hyprland";
    runtimeInputs = [
      coreutils
      hyprland'
      jq
      wayvnc
    ];
    runtimeEnv.NESTED_HYPRLAND_CONFIG = "${./hyprland.lua}";
    text = builtins.readFile ./nested-hyprland.sh;
  };

  # hyprctl needs an instance signature, which an agent's shell never has; there is only one.
  hyprctl = lib.hiPrio (
    writeShellScriptBin "hyprctl" ''
      if [[ -z ''${HYPRLAND_INSTANCE_SIGNATURE:-} ]]; then
        HYPRLAND_INSTANCE_SIGNATURE=$(${lib.getExe' hyprland' "hyprctl"} instances -j | ${lib.getExe jq} -r '.[0].instance // empty')
        export HYPRLAND_INSTANCE_SIGNATURE
      fi
      exec ${lib.getExe' hyprland' "hyprctl"} "$@"
    ''
  );

  packageManagerEnv = {
    COREPACK_ENABLE_NETWORK = "0";
    npm_config_manage_package_manager_versions = "false";
    pnpm_config_manage_package_manager_versions = "false";
    # pnpm 11 replaced managePackageManagerVersions with pmOnFail.
    pnpm_config_pm_on_fail = "ignore";
  };

  env = buildEnv {
    name = "agent-sandbox-env";
    # Match the host's development and inspection tools so agents can use PATH
    # instead of searching the shared store. Prefer Clang for cc and c++.
    paths = [
      agent-job
      agent-timings
      at-spi2-core
      bacon
      bashInteractive
      (lib.hiPrio binutils)
      bat
      bc
      betterleaks-push-gate.betterleaks
      betterleaks-push-gate.gh
      betterleaks-push-gate.git
      blood
      btop
      cargo
      cargo-audit
      cargo-deny
      cargo-nextest
      chromium'
      clang
      claude
      clippy
      codex'
      codex-image
      coreutils
      curl
      dbus
      diffutils
      dig
      docker-client
      docker-compose
      envsubst
      eza
      fd
      ffmpeg
      file
      findutils
      foot
      gawk
      (lib.setPrio ((clang.meta.priority or lib.meta.defaultPriority) + 1) gcc)
      git-lfs
      git-open-branch
      glib
      glibc.bin
      gnugrep
      gnumake
      gnupg
      gnused
      gnutar
      goose
      grim
      gzip
      htop-vim-navigation
      hyprctl
      hyprland'
      iets
      iets-classic
      imagemagick
      inotify-tools
      iproute2
      item-close
      jq
      killall
      ktx-tools
      less
      libva-utils
      lldb
      lua
      lshw
      man-db
      markdown-to-pdf
      media-gallery
      council
      mediainfo
      mold
      mpv
      mpvpaper
      neovim
      nestedHyprland
      nil
      nixfmt
      nmap
      nodejs
      pnpm
      nssTools
      openssh
      orcaCli
      p7zip
      pandoc
      pciutils
      pkg-config
      postgresql
      playwright
      procps
      pipewire
      pulseaudio
      (python3.withPackages (ps: [
        ps.av
        # PyAV's to_ndarray needs it, but PyAV doesn't declare it.
        ps.numpy
        ps.pygobject3
        ps.tomli-w
      ]))
      redis
      ripgrep
      agent-mail.client
      agent-github.client
      agent-vault
      agent-fal.client
      agent-colab.client
      dev-bin
      media-inspect
      rust-analyzer
      rust-lints
      rustc
      rustfmt
      sandboxDisplay
      nvdecCheck
      sandbox-runner
      sandbox-video
      sandboxSmoke
      sccache
      socat
      sops
      ssh-to-age
      sway
      swaybg
      tealdeer
      tmux
      tokei
      tree
      ts-lints
      unrar
      unzip
      usbutils
      utilLinuxTools
      uv
      vim
      vulkan-tools
      wayvnc
      wget
      which
      whois
      wireplumber
      wl-clipboard
      wlrctl
      worktree-closeout
      wtype
      xwayland
      xz
      youtube-shorts
      zip
      zoxide
      zsh
    ]
    ++ lib.optionals full [
      agent-memory
      antigravity-cli
      blender'
      frame-interpolation
      game-stream
      gflow-cli
      grok-build
      h1-reports
      host-switch
      last30days
      local-models
      media-transcribe
      qwen-prompt.opencode
      (writeShellScriptBin "opencode2" ''exec ${lib.getExe qwen-prompt.opencode} "$@"'')
      qwen-prompt
      re-toolkit
      reddit-answers
      reddit-read
      sandboxSteam
      sandboxSteamGame
      sbox-tools
      sculta-engines
      soulseek-rs
      source2viewer-cli
      tiktok-search
      unreal-sandbox.tools
      youtube-captions
      yt-dlp
    ]
    ++ lib.optionals full artcraft.packages;
  };

  sandboxDisplay = bloodTool {
    pname = "sandbox-display";
    description = "Start the agent sandbox's headless Wayland displays";
    runtimeInputs = [
      coreutils
      socat
    ];
  };

  entrypoint = writeShellApplication {
    name = "agent-sandbox-entrypoint";
    runtimeEnv = lib.optionalAttrs full {
      AGENT_SANDBOX_ANTIGRAVITY_MCP = writeText "antigravity-mcp.json" (
        builtins.toJSON {
          mcpServers = mcpClients.antigravity mcpServers;
        }
      );
      AGENT_SANDBOX_VENICE_E2EE = lib.getExe venice-e2ee;
      AGENT_SANDBOX_VENICE_E2EE_ADDRESS = (import ../../services/venice-e2ee/settings.nix).address;
      AGENT_SANDBOX_SOCKET_ACTIVATE = lib.getExe' systemd "systemd-socket-activate";
      ANTIGRAVITY_MERGE_JSON = lib.getExe (
        callPackage ../../../users/jesse/antigravity/merge-json.nix { }
      );
    };
    text = builtins.readFile ./entrypoint.sh;
  };

  nixConf = writeText "nix.conf" ''
    experimental-features = nix-command flakes
  '';

  # Managed settings outrank the user settings the sandbox seeds from the host. Agents never call
  # the LSP tool, and each sandbox's rust-analyzer held several GB.
  claudeManagedSettings = writeText "managed-settings.json" (
    builtins.toJSON {
      # Account homes other than ~/.claude don't get the user settings' env.
      env = import ./claude-telemetry-off.nix;
      enabledPlugins = {
        "rust-analyzer-lsp@claude-plugins-official" = false;
        # Home Manager's MCP plugin, which ~/.claude/skills carries in: every server it adds is
        # already in the sandbox's own plugin, except the host-only discord-context.
        "hm@skills-dir" = false;
      };
    }
  );

  # The work variant drops the sections about what it doesn't have, then says what else differs.
  workDroppedSections = [
    "Bot credentials"
    "Unreal Engine"
    "s&box"
    "Local model storage"
  ];
  sandboxInstructions =
    let
      sections = lib.splitString "\n## " (builtins.readFile ./CLAUDE.md);
      kept = lib.filter (
        section: !lib.any (title: lib.hasPrefix "${title}\n" section) workDroppedSections
      ) sections;
    in
    if full then
      builtins.readFile ./CLAUDE.md
    else
      lib.concatStringsSep "\n## " kept + "\n" + builtins.readFile ./work.md;
  instructions = writeText "agent-sandbox-instructions.md" sandboxInstructions;
  # Antigravity caps each rule file at 24,000 bytes (on line boundaries). Pack sandbox sections
  # greedily below 20,000 bytes per file so no section is truncated and growth keeps headroom.
  antigravitySandboxRules =
    let
      maxBytes = 20000;
      hardCap = 24000;
      rawSections = lib.splitString "\n## " sandboxInstructions;
      sections = lib.imap0 (i: s: if i == 0 then s else "## " + s) rawSections;
      chunks = lib.foldl' (
        acc: section:
        let
          sectionBytes = builtins.stringLength section;
        in
        assert lib.assertMsg (sectionBytes <= hardCap)
          "agent-sandbox section exceeds Antigravity's 24,000-byte per-file limit (${toString sectionBytes} bytes)";
        if acc == [ ] then
          [ section ]
        else
          let
            prev = lib.last acc;
            combined = prev + "\n" + section;
          in
          if builtins.stringLength combined <= maxBytes then
            (lib.init acc) ++ [ combined ]
          else
            acc ++ [ section ]
      ) [ ] sections;
      pad2 = n: if n < 10 then "0${toString n}" else toString n;
    in
    linkFarm "agent-sandbox-antigravity-rules" (
      lib.imap1 (i: text: {
        name = "agent-sandbox-${pad2 i}.md";
        path = writeText "agent-sandbox-${pad2 i}.md" (
          "---\ntrigger: always_on\n---\n" + (if lib.hasSuffix "\n" text then text else text + "\n")
        );
      }) chunks
    );

  grokConfig =
    let
      toml = formats.toml { };
      policy = import ./grok-policy.nix;
    in
    linkFarm "agent-sandbox-grok-config" {
      "requirements.toml" = toml.generate "grok-requirements.toml" policy.requirements;
      "managed_config.toml" = toml.generate "grok-managed-config.toml" (
        policy.managed
        // {
          paths.extra_rule_dirs = [ "/etc/grok/rules" ];
          mcp_servers = mcpClients.grok mcpServers;
        }
      );
      "rules/agent-sandbox.md" = instructions;
    };

  caBundle = "${cacert}/etc/ssl/certs/ca-bundle.crt";

  # Docker's own default profile, from the engine the host runs, with the additions that tools in
  # the image were shown to need. The work variant's sandboxes and disposable siblings run it;
  # Steam sandboxes run without seccomp.
  seccompProfile = runCommand "agent-sandbox-seccomp.json" { nativeBuildInputs = [ jq ]; } ''
    jq --slurpfile additions ${./seccomp-additions.json} '.syscalls += $additions[0]' \
      ${docker.moby-src}/vendor/github.com/moby/profiles/seccomp/default.json >$out
  '';

  # The image carries no store paths: the launcher mounts the host store read-only,
  # which also resolves the /run/opengl-driver symlinks that the NVIDIA CDI spec mounts.
  image = dockerTools.streamLayeredImage {
    name = "agent-sandbox";
    includeStorePaths = false;
    extraCommands = ''
      mkdir -p bin usr/bin ${dirOf fhsLoader} etc/nix etc/claude-code etc/codex etc/opencode etc/sway etc/fonts etc/ssl/certs tmp \
        etc/pipewire/pipewire.conf.d etc/wireplumber/wireplumber.conf.d
      # WebKit's media buffer writes to the hardcoded /var/tmp, which joins the on-disk /tmp.
      mkdir var
      ln -s /tmp var/tmp
      ln -s ${bashInteractive}/bin/bash bin/sh
      ln -s ${bashInteractive}/bin/bash bin/bash
      ln -s ${coreutils}/bin/env usr/bin/env
      ln -s ${orcaCli}/bin/orca-ide usr/bin/orca-ide
      # The CLI only renders Compose files; stacks run through sandbox-runner on the host engine.
      mkdir -p usr/libexec/docker/cli-plugins
      ln -s ${docker-compose}/libexec/docker/cli-plugins/docker-compose usr/libexec/docker/cli-plugins/docker-compose
      # For prebuilt binaries uploaded over SSH.
      ln -s ${nix-ld}/libexec/nix-ld ${fhsLoader}
      ln -s ${nixConf} etc/nix/nix.conf
      ln -s ${fontconfig.out}/etc/fonts/conf.d etc/fonts/conf.d
      ln -s ${tzdata}/share/zoneinfo etc/zoneinfo
      # Steam's bundled libcurl ignores SSL_CERT_FILE and reads Debian's bundle path.
      ln -s ${caBundle} etc/ssl/certs/ca-bundle.crt
      ln -s ${caBundle} etc/ssl/certs/ca-certificates.crt
      mkdir -p etc/ssh
      ln -s ${./ssh_config} etc/ssh/ssh_config
      ln -s ${./sway.conf} etc/sway/config
      ln -s ${./nested-sway.conf} etc/sway/nested
      ln -s ${./pipewire.conf} etc/pipewire/pipewire.conf.d/50-agent-sandbox.conf
      ln -s ${./wireplumber.conf} etc/wireplumber/wireplumber.conf.d/50-agent-sandbox.conf
      ln -s ${instructions} etc/claude-code/CLAUDE.md
      ln -s ${claudeManagedSettings} etc/claude-code/managed-settings.json
      # A copy, since the launcher mounts its own file here for alternate accounts.
      cp ${codexSystemConfig} etc/codex/config.toml
    ''
    + lib.optionalString full ''
      ln -s ${opencodeSystemConfig} etc/opencode/opencode.json
      ln -s ${grokConfig} etc/grok
      ln -s ${./gitconfig} etc/gitconfig
      # REA's firmware and process tools take ps only from fixed system paths, never PATH.
      ln -s ${procps}/bin/ps bin/ps
    ''
    + ''
      echo 'hosts: files dns' > etc/nsswitch.conf
    '';
    config = {
      Entrypoint = [ (lib.getExe entrypoint) ];
      Cmd = [
        "claude"
        "--dangerously-skip-permissions"
      ];
      Env = lib.mapAttrsToList (name: value: "${name}=${value}") (
        {
          PATH = "${env}/bin:/usr/bin";
          LANG = "C.UTF-8";
          CLAUDE_CODE_SANDBOXED = "1";
          # Claude Code reads these only from its launch environment. They drop the rm prompts it
          # can skip; removing the working directory, its parents or $HOME still prompts.
          CLAUDE_CODE_DISABLE_SUBSTITUTION_RM_PROMPT = "1";
          CLAUDE_CODE_DISABLE_INLINE_SHELL_RM_PROMPT = "1";
          CLAUDE_CODE_DISABLE_MOUNTED_DRIVE_RM_PROMPT = "1";
          ORCA_CLI_COMMAND = "orca-ide";
          GI_TYPELIB_PATH = lib.makeSearchPath "lib/girepository-1.0" [
            at-spi2-core
            gobject-introspection
          ];
          LOCALE_ARCHIVE = "${glibcLocales}/lib/locale/locale-archive";
          # As on NixOS: the host's /etc/localtime is mounted, and a TZ that names a zone resolves
          # through TZDIR for glibc and /etc/zoneinfo for readers that ignore TZDIR, such as chrono.
          TZDIR = "/etc/zoneinfo";
          SSL_CERT_FILE = caBundle;
          NIX_SSL_CERT_FILE = caBundle;
          FONTCONFIG_FILE = "${makeFontsConf {
            fontDirectories = [
              dejavu_fonts
              liberation_ttf
            ];
          }}";
          NIX_REMOTE = "daemon";
          NIX_LD = "${glibc}/lib/${dynamicLinker}";
          NIX_LD_LIBRARY_PATH = nixLdLibraryPath;
          NIX_PATH = "nixpkgs=${path}";
          # python-build-standalone runs through nix-ld, so its wheels load; a Nix Python's venv
          # cannot find libstdc++.
          UV_PYTHON_PREFERENCE = "only-managed";
          DISABLE_AUTOUPDATER = "1";
          DBUS_SESSION_BUS_CONFIG = "${dbus}/share/dbus-1/session.conf";
          WLR_BACKENDS = "headless";
          WLR_HEADLESS_OUTPUTS = "1";
          WLR_LIBINPUT_NO_DEVICES = "1";
          XDG_SESSION_TYPE = "wayland";
          WAYLAND_DISPLAY = "wayland-1";
          MOZ_ENABLE_WAYLAND = "1";
          NIXOS_OZONE_WL = "1";
          PLAYWRIGHT_BROWSERS_PATH = "${playwright-browsers}";
          PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS = "true";
          NODE_PATH = playwrightNodePath;
          GST_PLUGIN_SYSTEM_PATH_1_0 = gstPluginSystemPath;
          # WPE's GStreamer download buffer can pause HTTP video with the whole clip cached.
          WPE_SHELL_DISABLE_MEDIA_DISK_CACHE = "1";
          CARGO_PROFILE_DEV_DEBUG = "line-tables-only";
          CARGO_PROFILE_TEST_DEBUG = "line-tables-only";
          "CARGO_TARGET_${stdenv.hostPlatform.rust.cargoEnvVarTarget}_RUSTFLAGS" =
            "-C link-arg=-fuse-ld=mold";
          # The cache lands in the sandboxes' shared home, never the host's: a sandbox must not
          # write objects the host links. Each container runs its own server, so each enforces
          # the size cap on its own.
          RUSTC_WRAPPER = "sccache";
          SCCACHE_CACHE_SIZE = "30G";
        }
        // packageManagerEnv
        // lib.optionalAttrs full {
          UNREAL_MCP_URL = unrealMcp.url;
          # As CLAUDE_CODE_SANDBOXED does for Claude: until a folder is trusted, Grok leaves out its
          # instructions and Orca's hooks.
          GROK_FOLDER_TRUST = "0";
          # Chromium's sandbox can't start in the container; REA launches it for site analysis.
          REA_BROWSER_NO_SANDBOX = "true";
        }
      );
    };
  };

  imageEnv = {
    AGENT_SANDBOX_IMAGE = image;
    # Prefix numeric-leading tags so ShellCheck does not mistake the generated
    # environment assignment for arithmetic (SC2100).
    AGENT_SANDBOX_TAG = "hash-${image.imageTag}";
  };

  previewPorts = writeShellApplication {
    name = "agent-sandbox-preview-ports";
    runtimeInputs = [
      coreutils
      util-linux
    ];
    text = builtins.readFile ./agent-sandbox-preview-ports.sh;
  };

  launcherInputs = [
    bashInteractive
    coreutils
    findutils
    getent
    gnugrep
    gnused
    iproute2
    nodejs
    openssh
    socat
    sqlite
    systemd
    util-linux
  ];
  launcherEnv = imageEnv // {
    AGENT_SANDBOX_CODEX = lib.getExe codex;
    AGENT_SANDBOX_CODEX_SYSTEM_CONFIG = "${codexSystemConfig}";
    AGENT_SANDBOX_DEV_BIN = lib.getExe dev-bin-broker;
    AGENT_SANDBOX_EGRESS_ENV = egressEnv;
    AGENT_SANDBOX_EGRESS_DIRECT_ENV = egressDirectEnv;
    AGENT_SANDBOX_EMPTY_DIR = "${emptyDirectory}";
    # The PATH an agent with an Orca hook bridge runs with: the curl shim leads,
    # so hook URLs route through the private relay socket.
    AGENT_SANDBOX_ORCA_PATH = "${orcaCurl}/bin:${env}/bin:/usr/bin";
    # Claude, Grok and OpenCode read these from the image; Codex mounts them, and agy mounts split rule files below its 24 KB per-file cap.
    AGENT_SANDBOX_INSTRUCTIONS = "${instructions}";
    AGENT_SANDBOX_AGY_RULES = "${antigravitySandboxRules}";
    AGENT_SANDBOX_MOUNT_POINT = "${./mount-point.mjs}";
    AGENT_SANDBOX_ORCA_RELAY = lib.getExe orcaRelay;
    AGENT_SANDBOX_PREVIEW_PORTS_TOOL = lib.getExe previewPorts;
    AGENT_SANDBOX_RUNNER = lib.getExe runner;
    AGENT_SANDBOX_SECCOMP = "${seccompProfile}";
    AGENT_SANDBOX_SYNC_CREDENTIALS = lib.getExe syncCredentials;
    AGENT_SANDBOX_VARIANT = variant;
  };
  bloodLauncher = bloodTool {
    pname = "agent-sandbox";
    description = "Run an agent or a command in a Docker sandbox";
    runtimeInputs = launcherInputs ++ lib.optional full local-models;
    runtimeEnv = launcherEnv;
  };
  oldLauncher = writeShellApplication {
    name = "agent-sandbox-old";
    runtimeInputs =
      launcherInputs
      ++ [
        jq
        procps
      ]
      ++ lib.optional full local-models;
    runtimeEnv = launcherEnv // {
      AGENT_SANDBOX_EGRESS_LIB = "${./egress.sh}";
      AGENT_SANDBOX_STEAM_WORKSPACE_LIB = "${./steam-workspace.sh}";
    };
    text = builtins.readFile ./agent-sandbox.sh;
  };
  # Every bot and worker starts through this, so a file can put the old launcher back without a switch.
  startLauncher =
    { new, old }:
    writeShellApplication {
      name = "agent-sandbox";
      text = ''
        if [[ -e $HOME/.config/agent-sandbox/use-old-launcher ]]; then
          echo "agent-sandbox: starting with agent-sandbox-old, as ~/.config/agent-sandbox/use-old-launcher asks" >&2
          exec ${old} "$@"
        fi
        exec ${new} "$@"
      '';
    };
  launcher = startLauncher {
    new = lib.getExe bloodLauncher;
    old = lib.getExe oldLauncher;
  };

  codexServer = writeShellApplication {
    name = "agent-sandbox-codex-server";
    runtimeInputs = [
      coreutils
      findutils
      getent
      jq
      socat
    ];
    runtimeEnv = imageEnv // {
      AGENT_SANDBOX_CODEX_SERVER_ENTRYPOINT = lib.getExe codexServerEntrypoint;
      AGENT_SANDBOX_EGRESS_LIB = "${./egress.sh}";
      AGENT_SANDBOX_EGRESS_ENV = egressEnv;
    };
    text = builtins.readFile ./agent-sandbox-codex-server.sh;
  };

  sshProxy = writeShellApplication {
    name = "agent-sandbox-ssh";
    runtimeInputs = [
      coreutils
      systemd
    ];
    runtimeEnv.AGENT_SANDBOX_SSHD = lib.getExe' openssh "sshd";
    text = builtins.readFile ./agent-sandbox-ssh.sh;
  };

  clean = bloodTool {
    pname = "agent-sandbox-clean";
    description = "Clear the home that all agent sandboxes share";
    runtimeInputs = [
      coreutils
      findutils
      systemd
    ];
  };

  syncCredentials = writeShellApplication {
    name = "agent-sandbox-sync-credentials";
    runtimeInputs = [
      coreutils
      diffutils
      jq
    ];
    runtimeEnv = {
      AGENT_SANDBOX_CLAUDE_CREDENTIALS_LIB = "${./claude-credentials.sh}";
      AGENT_SANDBOX_GROK_CREDENTIALS_LIB = "${./grok-credentials.sh}";
    };
    text = builtins.readFile ./agent-sandbox-sync-credentials.sh;
  };

  renewClaudeLogin = writeShellScriptBin "claude-login-renew" ''
    exec ${lib.getExe nodejs} -- ${nodeTools}/lib/agent-sandbox/dist/claude-login-renew.js "$@"
  '';

  renewGrokLogin = writeShellApplication {
    name = "grok-login-renew";
    runtimeInputs = [
      coreutils
      grok-build
      jq
      libnotify
    ];
    text = builtins.readFile ./grok-login-renew.sh;
  };

  killAll = bloodTool {
    pname = "agent-sandbox-kill";
    description = "Stop and remove every agent sandbox";
    runtimeInputs = [
      clean
      coreutils
      findutils
      procps
      systemd
    ];
  };

  botHome = writeShellApplication {
    name = "agent-sandbox-bot-home";
    runtimeInputs = [ coreutils ];
    text = builtins.readFile ./agent-sandbox-bot-home.sh;
  };

  execAgent = bloodTool {
    pname = "agent-sandbox-exec";
    description = "Run an agent in a sandbox named for its Orca workspace";
    runtimeInputs = [
      botHome
      coreutils
      nodejs
      safe-git
    ];
    runtimeEnv = {
      AGENT_SANDBOX_HOOK_PROXY = lib.getExe hookProxy;
      AGENT_SANDBOX_PREPARE_ORCA_HOOKS = lib.getExe prepareOrcaHooks;
      AGENT_SANDBOX_LAUNCHER = lib.getExe launcher;
      AGENT_SANDBOX_MOUNT_POINT = "${./mount-point.mjs}";
    };
  };

  resumeAgent = writeShellApplication {
    name = "agent-sandbox-resume";
    runtimeInputs = [
      botHome
      coreutils
      execAgent
      jq
      safe-git
    ];
    runtimeEnv = {
      AGENT_SANDBOX_HOST_BOT_IDS = lib.concatStringsSep " " (import ./host-bots.nix);
      AGENT_SANDBOX_STEAM_WORKSPACE_LIB = "${./steam-workspace.sh}";
    };
    text = builtins.readFile ./agent-sandbox-resume.sh;
  };
in
symlinkJoin {
  name = "agent-sandbox";
  passthru = {
    inherit variant;
    imageRef = "agent-sandbox:${image.imageTag}";
    inherit
      antigravitySandboxRules
      grokConfig
      image
      instructions
      previewPorts
      seccompProfile
      ;
    smoke = sandboxSmoke;
    launcherTests =
      runCommand "agent-sandbox-launcher-tests"
        (
          packageManagerEnv
          // {
            AGENT_SANDBOX = unwrapped "agent-sandbox";
            AGENT_SANDBOX_CLEAN = unwrapped "agent-sandbox-clean";
            # Only the launcher's own inputs, so a missing one fails here. The stand-ins need jq.
            AGENT_SANDBOX_PATH = lib.makeBinPath (launcherInputs ++ [ jq ]);
            nativeBuildInputs = [
              bashInteractive
              git
              gnused
              jq
              nodejs
              pnpm
              procps
              python3
              socat
              strace
              util-linux
            ];
          }
        )
        ''
          cp ${./claude-credentials.sh} claude-credentials.sh
          cp ${./grok-credentials.sh} grok-credentials.sh
          cp ${./agent-sandbox-sync-credentials.sh} agent-sandbox-sync-credentials.sh
          cp ${./mount-point.mjs} mount-point.mjs
          cp ${./steam-workspace.sh} steam-workspace.sh
          cp ${./egress.sh} egress.sh
          cp ${./agent-sandbox-preview-ports.sh} agent-sandbox-preview-ports.sh
          cp ${./test-launcher-mounts.py} test-launcher-mounts.py
          python3 -B test-launcher-mounts.py -v
          cp ${./test-mail-mount.py} test-mail-mount.py
          python3 -B test-mail-mount.py -v
          mkdir pinned-project
          (
            cd pinned-project
            echo '{"packageManager":"pnpm@10.12.1"}' > package.json
            export HOME="$TMPDIR/pnpm-home"
            test "$(pnpm --version)" = "${pnpm.version}"
          )
          touch $out
        '';
    previewPortsTests =
      runCommand "agent-sandbox-preview-ports-tests"
        {
          nativeBuildInputs = [
            bashInteractive
            coreutils
            python3
            util-linux
          ];
        }
        ''
          cp ${./agent-sandbox-preview-ports.sh} agent-sandbox-preview-ports.sh
          cp ${./test-preview-ports.py} test-preview-ports.py
          python3 -B test-preview-ports.py -v
          touch $out
        '';
    claudeLoginTests =
      runCommand "agent-sandbox-claude-login-tests"
        {
          nativeBuildInputs = [
            bashInteractive
            coreutils
            jq
            nodejs
            openssl
          ];
          CLAUDE = lib.getExe claude-code;
          RENEW = "${nodeTools}/lib/agent-sandbox/dist/claude-login-renew.js";
          SYNC = "${./agent-sandbox-sync-credentials.sh}";
          AGENT_SANDBOX_CLAUDE_CREDENTIALS_LIB = "${./claude-credentials.sh}";
          AGENT_SANDBOX_GROK_CREDENTIALS_LIB = "${./grok-credentials.sh}";
        }
        ''
          openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=test \
            -addext 'subjectAltName=DNS:*.anthropic.com,DNS:*.claude.com,DNS:claude.ai' \
            -keyout test.key -out test.crt 2>/dev/null
          export TEST_CA=$PWD/test.crt TEST_CERT=$PWD/test.crt TEST_KEY=$PWD/test.key
          cp ${./test-claude-login.mjs} test-claude-login.mjs
          node --test test-claude-login.mjs
          touch $out
        '';
    grokLoginTests =
      runCommand "agent-sandbox-grok-login-tests"
        {
          nativeBuildInputs = [
            bashInteractive
            coreutils
            diffutils
            grok-build
            jq
            nodejs
            (writeShellScriptBin "notify-send" ''echo "$@" >>"$NOTICES"'')
          ];
          GROK = lib.getExe grok-build;
          RENEW = "${./grok-login-renew.sh}";
          SYNC = "${./agent-sandbox-sync-credentials.sh}";
          AGENT_SANDBOX_CLAUDE_CREDENTIALS_LIB = "${./claude-credentials.sh}";
          AGENT_SANDBOX_GROK_CREDENTIALS_LIB = "${./grok-credentials.sh}";
        }
        ''
          cp ${./test-grok-login.mjs} test-grok-login.mjs
          node --test test-grok-login.mjs
          touch $out
        '';
    grokConfigTests =
      runCommand "agent-sandbox-grok-config-tests"
        {
          nativeBuildInputs = [
            bubblewrap
            grok-build
            jq
          ];
        }
        ''
          cp ${./test-grok-config.sh} test-grok-config.sh
          bash -eu -o pipefail test-grok-config.sh ${grokConfig}
          touch $out
        '';
    nodeTests = nodeTools.tests.unit;
    displayTests =
      runCommand "sandbox-display-tests"
        {
          SANDBOX_DISPLAY = unwrapped "sandbox-display";
          nativeBuildInputs = [
            python3
            socat
          ];
        }
        ''
          python3 -B ${./test-sandbox-display.py} -v
          touch $out
        '';
    steamTests =
      runCommand "sandbox-steam-tests"
        {
          nativeBuildInputs = [
            bashInteractive
            coreutils
            sandboxSteamPython
          ];
        }
        ''
          cp ${./sandbox-steam.py} sandbox-steam.py
          cp ${./test-sandbox-steam.py} test-sandbox-steam.py
          SANDBOX_STEAM_GAME=${sandboxSteamGame}/bin/sandbox-steam-game python3 -B test-sandbox-steam.py -v
          touch $out
        '';
    execTests =
      runCommand "agent-sandbox-exec-tests"
        {
          AGENT_SANDBOX_CLEAN = unwrapped "agent-sandbox-clean";
          AGENT_SANDBOX_EXEC = unwrapped "agent-sandbox-exec";
          nativeBuildInputs = [
            bashInteractive
            git
            jq
            nodejs
            python3
          ];
        }
        ''
          cp ${./agent-sandbox-bot-home.sh} agent-sandbox-bot-home.sh
          cp ${./agent-sandbox-resume.sh} agent-sandbox-resume.sh
          cp ${./mount-point.mjs} mount-point.mjs
          cp ${./steam-workspace.sh} steam-workspace.sh
          cp ${./prepare-orca-hooks.py} prepare-orca-hooks.py
          cp ${./test-agent-sandbox-exec.py} test-agent-sandbox-exec.py
          cp ${./test-prepare-orca-hooks.py} test-prepare-orca-hooks.py
          SAFE_GIT=${lib.getExe safe-git} python3 -B test-agent-sandbox-exec.py -v
          python3 -B test-prepare-orca-hooks.py -v
          touch $out
        '';
    killTests =
      runCommand "agent-sandbox-kill-tests"
        {
          AGENT_SANDBOX_CLEAN = unwrapped "agent-sandbox-clean";
          AGENT_SANDBOX_KILL = unwrapped "agent-sandbox-kill";
          nativeBuildInputs = [
            procps
            python3
          ];
        }
        ''
          python3 -B ${./test-agent-sandbox-kill.py} -v
          touch $out
        '';
    toolTests = linkFarm "agent-sandbox-tool-tests" (
      lib.genAttrs [
        "agent-sandbox"
        "agent-sandbox-clean"
        "agent-sandbox-exec"
        "agent-sandbox-kill"
        "sandbox-display"
        "sandbox-smoke"
      ] (pname: (bareTool pname).tests.unit)
    );
    launcherOpencodeTests =
      runCommand "agent-sandbox-launcher-opencode-tests"
        {
          AGENT_SANDBOX = unwrapped "agent-sandbox";
          nativeBuildInputs = [
            bashInteractive
            codex
            coreutils
            jq
            nodejs
            python3
            sqlite
            util-linux
          ];
        }
        ''
          cp ${./agent-sandbox-sync-credentials.sh} agent-sandbox-sync-credentials.sh
          cp ${./claude-credentials.sh} claude-credentials.sh
          cp ${./grok-credentials.sh} grok-credentials.sh
          cp ${./mount-point.mjs} mount-point.mjs
          cp ${./test-launcher-opencode.py} test-launcher-opencode.py
          cp ${codexSystemConfig} codex-system-config.toml
          cp ${./test-launcher-antigravity-store.py} test-launcher-antigravity-store.py
          python3 -B test-launcher-opencode.py -v
          python3 -B test-launcher-antigravity-store.py -v
          touch $out
        '';
    oldLauncherTests =
      runCommand "agent-sandbox-old-launcher-tests"
        {
          AGENT_SANDBOX_CLEAN = unwrapped "agent-sandbox-clean";
          nativeBuildInputs = [
            bashInteractive
            codex
            git
            jq
            nodejs
            procps
            python3
            socat
            sqlite
            util-linux
          ];
        }
        ''
          sed -e 's|^runtime=/run/user/$uid$|runtime=$XDG_RUNTIME_DIR|' \
            -e 's|^media_library=/mnt/media$|media_library=''${AGENT_SANDBOX_MEDIA_LIBRARY:-/mnt/media}|' \
            ${./agent-sandbox.sh} >agent-sandbox.sh
          cp ${./egress.sh} egress.sh
          cp ${./steam-workspace.sh} steam-workspace.sh
          cp ${./agent-sandbox-sync-credentials.sh} agent-sandbox-sync-credentials.sh
          cp ${./agent-sandbox-preview-ports.sh} agent-sandbox-preview-ports.sh
          cp ${./claude-credentials.sh} claude-credentials.sh
          cp ${./grok-credentials.sh} grok-credentials.sh
          cp ${./mount-point.mjs} mount-point.mjs
          cp ${codexSystemConfig} codex-system-config.toml
          cp ${./test-launcher-mounts.py} test-launcher-mounts.py
          cp ${./test-launcher-opencode.py} test-launcher-opencode.py
          cp ${./test-launcher-antigravity-store.py} test-launcher-antigravity-store.py
          export AGENT_SANDBOX="bash -o errexit -o nounset -o pipefail $PWD/agent-sandbox.sh"
          (
            export HOME="$TMPDIR/host"
            start=${
              lib.getExe (startLauncher {
                new = "printf 'new<%s>'";
                old = "printf 'old<%s>'";
              })
            }
            mkdir -p "$HOME/.config/agent-sandbox"
            [[ $("$start" --codex "a b" 2>&1) == "new<--codex>new<a b>" ]]
            touch "$HOME/.config/agent-sandbox/use-old-launcher"
            [[ $("$start" --codex "a b" 2>/dev/null) == "old<--codex>old<a b>" ]]
          )
          python3 -B test-launcher-mounts.py -v
          python3 -B test-launcher-opencode.py -v
          python3 -B test-launcher-antigravity-store.py -v
          touch $out
        '';
    codexTests =
      runCommand "agent-sandbox-codex-tests"
        {
          nativeBuildInputs = [
            bashInteractive
            python3
          ];
        }
        ''
          cp ${./codex.sh} codex.sh
          cp ${writeText "codex-model.sh" codexModelText} codex-model.sh
          cp ${./codex-tui-log.sh} codex-tui-log.sh
          cp ${./test-codex.py} test-codex.py
          python3 -B test-codex.py -v
          touch $out
        '';
  };
  paths = [
    launcher
    oldLauncher
    previewPorts
    codexServer
    execAgent
    resumeAgent
    clean
    killAll
    sshProxy
    syncCredentials
    renewClaudeLogin
  ]
  ++ lib.optionals full [
    renewGrokLogin
    unreal-sandbox.installer
  ];
  meta = {
    description = "Run Claude Code, Codex, Antigravity, OpenCode or Grok in a Docker sandbox with the GPU and a headless Wayland session";
    mainProgram = "agent-sandbox";
    platforms = if full then [ "x86_64-linux" ] else lib.platforms.linux;
  };
}
