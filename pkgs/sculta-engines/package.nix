{
  buildEnv,
  callPackage,
  lib,
  makeBinaryWrapper,
  python3,
  runCommand,
  runtimeShell,
  vulkan-loader,
  writeShellApplication,
}:
let
  engine = callPackage ./engine.nix { };

  sculta = engine {
    pname = "sculta";
    version = "0.4.6-unstable-2026-12-12";
    rev = "9edceb9c808c3e370710b7976dfba122a5cba7c0";
    hash = "sha256-gojGpqrY22jN+gVTznp9c95uolR8rCASTNRATfT6nqc=";
    cargoHash = "sha256-igUGUuTde9lFLZKsaK0gn76h42FuegEM1kRfr6RZAgE=";
    packages = [
      "sculta-cli"
      "sculta-mcp"
    ];
    license = lib.licenses.gpl3Plus;
    description = "Headless B-rep and polyhedral 3D modeling engine for agents";
    mainProgram = "sculta";
  };

  hullyeah = engine {
    pname = "hullyeah";
    version = "0.4.0-unstable-2026-12-09";
    rev = "da43dee73d5c20b9f2c15b2b71158d02223973be";
    hash = "sha256-Dy4WFJ5Up0q526R6lJeJXj0A8drOvaIK4mvo+BzvgBg=";
    cargoHash = "sha256-LaAJp0665Xqau5CVKbWB1c+VGclqxLaGy9fUcasZnTM=";
    packages = [
      "hullyeah-cli"
      "hullyeah-mcp"
    ];
    license = with lib.licenses; [
      mit
      asl20
    ];
    description = "Headless mesh conditioning, LOD and collision hull engine for agents";
    mainProgram = "hullyeah";
  };

  bonedry = engine {
    pname = "bonedry";
    version = "0.2.0";
    rev = "be28c17cebe86d4c6d7d508c2ac3c9a39c2efabc";
    hash = "sha256-bMprysV37V2GpT86V964o6Q9ekazX1ZTs30/TcgfPko=";
    cargoHash = "sha256-Jglq9K2DWTPvHDMuslTeVY19RWxPigFjR6yTdVbhA2U=";
    packages = [ "bonedry-cli" ];
    license = lib.licenses.mit;
    description = "Headless rigging, kinematics and animation engine for agents";
    mainProgram = "bonedry";
  };

  jolteon = engine {
    pname = "jolteon";
    version = "0.1.0-unstable-2026-12-10";
    rev = "211fdc43be42782a6597f5432a77b14f6e5b5b29";
    hash = "sha256-lGyxgFrWBHeteumYGpnuOP2ahrZJXhIZD717Jilz9vM=";
    cargoHash = "sha256-0xCzkCxSy3GiQGbScZnyc/T2+QAr58LqAFZc1Mgrp/s=";
    packages = [ "jolteon-cli" ];
    # The Vulkan backend loads libvulkan at runtime and embeds its SPIR-V.
    buildFeatures = [ "gpu" ];
    # A GPU build otherwise defaults to auto, which takes the GPU outside the scheduler.
    postPatch = ''
      substituteInPlace crates/jolteon-cli/src/main.rs --replace-fail '{ Self::Auto }' '{ Self::Cpu }'
    '';
    postInstall = ''
      mkdir -p $out/libexec
      mv $out/bin/jolteon $out/libexec/jolteon
      substitute ${./jolteon-gpu-guard.sh} $out/bin/jolteon \
        --replace-fail "#!/usr/bin/env bash" "#!${runtimeShell}" --subst-var out
      chmod +x $out/bin/jolteon
    '';
    # After fixup's RPATH shrinking, which drops a library nothing links against.
    postFixup = ''
      patchelf --add-rpath ${lib.getLib vulkan-loader}/lib $out/libexec/jolteon
    '';
    license = lib.licenses.mit;
    description = "Headless CPU and Vulkan 3D renderer for agents";
    mainProgram = "jolteon";
  };

  rootcause = engine {
    pname = "rootcause";
    version = "0.1.0-unstable-2026-12-10";
    rev = "3c993c50bb1ac86576d937660b1fc7a65131b9a1";
    hash = "sha256-TjF5mhTjn7DYwKUpPNosKEm/EZuMmkDGtrnuJC4hFHo=";
    cargoHash = "sha256-xaHw6FCRMDY+K9B9WnJYHH7ijQeK8Qak8b8tQFXVITs=";
    packages = [ "rootcause-cli" ];
    nativeBuildInputs = [ makeBinaryWrapper ];
    # Scene previews render through Jolteon.
    postInstall = ''
      wrapProgram $out/bin/rootcause --set-default JOLTEON_BIN ${lib.getExe jolteon}
    '';
    license = lib.licenses.mit;
    description = "Procedural terrain, flora and world generation engine for agents";
    mainProgram = "rootcause";
  };

  engines = {
    inherit
      sculta
      hullyeah
      bonedry
      jolteon
      rootcause
      ;
  };

  # Upstream's stdio gateway finds each engine's MCP binary on PATH.
  goalPlanner = writeShellApplication {
    name = "sculta-goal-planner";
    runtimeInputs = [ python3 ] ++ lib.attrValues engines;
    text = ''
      export STACK_REPOS=''${STACK_REPOS:-/var/empty}
      output=''${SCULTA_GOAL_PLANNER_OUTPUT:-''${XDG_CACHE_HOME:-$HOME/.cache}/sculta-goal-planner}
      exec python3 -B -E -s ${sculta.src}/examples/goal-planner/gateway.py --output "$output" "$@"
    '';
  };

  localNote =
    name: extra:
    builtins.toFile "${name}-local.md" (
      ''

        ## On this machine

        Nix installs ${name} from source on the host and in every agent sandbox, and registers its
        `${name}` MCP server for Claude Code, Codex and OpenCode. Use the installed commands and
        server; never download, `npx`, `npm install`, `cargo install` or build the engine yourself.
        The `goal-planner` MCP server provides `achieve`, which drives Sculta, Hullyeah, BoneDry,
        Jolteon and RootCause together.
      ''
      + extra
    );

  skill =
    name: source: extra:
    runCommand "${name}-skill" { } ''
      mkdir -p $out
      cat ${source} ${localNote name extra} > $out/SKILL.md
    '';

  skills = {
    sculta = skill "sculta" "${sculta.src}/SKILL.md" "";
    hullyeah = skill "hullyeah" "${hullyeah.src}/SKILL.md" "";
    bonedry = skill "bonedry" "${bonedry.src}/SKILL.md" "";
    jolteon = skill "jolteon" "${jolteon.src}/SKILL.md" ''

      The MCP server and `jolteon` render on the CPU by default. `jolteon --backend gpu` (or
      `vulkan`, and `eval-worker --backend vulkan`) uses the RTX 5090 through Vulkan ray queries and
      must run under the shared GPU scheduler, for example
      `gpu-run --vram 4GiB --name jolteon -- jolteon eval scene.jolt --backend gpu --out out.png`.
      Without a lease, `--backend auto` falls back to the CPU and `gpu` or `vulkan` refuses to start.
      On Vulkan, `realtime` and `fast` work, but `engine="pt"` fails with "invalid Vulkan pass layout"
      at this revision, so path trace on the CPU. A 640x360 render took about 220 MiB of VRAM; 4 GiB
      leaves room for large scenes and high resolutions.
    '';
    rootcause = skill "rootcause" "${rootcause.src}/plugin/skills/rootcause/SKILL.md" "";
    goal-planner = runCommand "goal-planner-skill" { } ''
      install -Dm644 ${./skills/goal-planner/SKILL.md} $out/SKILL.md
    '';
  };
in
buildEnv {
  name = "sculta-engines";
  paths = lib.attrValues engines ++ [ goalPlanner ];
  passthru = {
    inherit engines goalPlanner skills;
  };
  meta = {
    description = "Sculta and its sister engines, with their MCP servers and goal planner";
    platforms = lib.platforms.linux;
  };
}
