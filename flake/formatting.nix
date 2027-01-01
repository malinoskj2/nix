{ inputs, lib, ... }:
{
  imports = [ inputs.treefmt-nix.flakeModule ];

  perSystem =
    { config, pkgs, ... }:
    let
      globs = lib.concatMap (formatter: formatter.includes or [ ]) (
        lib.attrValues config.treefmt.settings.formatter
      );
      # treefmt's "*" also crosses directories, so "*.ext" matches in any directory.
      matches =
        path: glob:
        let
          regex = lib.concatMapStrings (c: if c == "*" then ".*" else lib.escapeRegex c) (
            lib.stringToCharacters glob
          );
        in
        builtins.match regex path != null;
      shellScript = path: lib.hasSuffix ".sh" path || lib.hasSuffix ".bash" path;
      scriptScope =
        path:
        let
          parts = lib.splitString "/" path;
        in
        lib.concatStringsSep "/" (
          if lib.head parts == "pkgs" && lib.length parts > 3 then lib.take 3 parts else lib.init parts
        );
    in
    {
      # treefmt-nix's check formats the whole tree on every commit; this one reruns only for
      # the units a commit changed.
      treefmt.flakeCheck = false;
      checks.treefmt = import ./unit-checks.nix { inherit lib pkgs; } {
        name = "treefmt";
        context =
          path:
          [
            ".editorconfig"
            ".stylua.toml"
            "ruff.toml"
          ]
          # ShellCheck follows what a script sources: anything in its package, or else its directory.
          ++ lib.optional (shellScript path && lib.hasInfix "/" path) (scriptScope path);
        include = path: lib.any (matches "/${path}") globs || lib.any (matches path) globs;
        script = ''
          cp -r --no-preserve=mode "$src" "$TMPDIR/tree"
          cd "$TMPDIR/tree"
          ${lib.getExe config.treefmt.package} --config-file=${config.treefmt.build.configFile} \
            --tree-root="$PWD" --walk=filesystem --no-cache --on-unmatched=debug
          unformatted=0
          for file in "''${list[@]}"; do
            if ! cmp -s "$src/$file" "$file"; then
              diff -u "$src/$file" "$file" || true
              echo "$file is not formatted; run nix fmt" >&2
              unformatted=1
            fi
          done
          [ "$unformatted" -eq 0 ]
        '';
      };

      treefmt = {
        programs = {
          deadnix.enable = true;
          nixfmt.enable = true;
          ruff-check.enable = true;
          ruff-format.enable = true;
          shellcheck.enable = true;
          shfmt = {
            enable = true;
            # Simplifying would unquote the expansions that the scripts quote inside [[ ]].
            simplify = false;
            # The flags below make shfmt ignore .editorconfig, and the module no longer defaults to 2.
            indent_size = 2;
          };
          statix.enable = true;
          stylua.enable = true;
        };

        settings = {
          global.excludes = [ "hosts/*/hardware-configuration.nix" ];
          formatter = {
            # direnv's stdlib, not a standalone shell script.
            shellcheck.excludes = [ ".envrc" ];

            # Indents switch cases; programs.shfmt has no option for it.
            shfmt.options = [ "-ci" ];

            # Lint before formatting so fixes are formatted in the same run.
            deadnix.priority = 1;
            statix.priority = 2;
            nixfmt.priority = 3;
            ruff-check.priority = 1;
            ruff-format.priority = 2;
          };
        };
      };
    };
}
