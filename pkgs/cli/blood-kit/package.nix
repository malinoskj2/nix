{
  blood,
  jq,
  lib,
  makeBinaryWrapper,
  stdenvNoCC,
}:
let
  inherit (lib) fileset;
  isTest = file: lib.hasSuffix "_tests.blood" file.name;
  sources = directory: fileset.union (directory + "/package.blood") (directory + "/src");
  withTests =
    directory:
    fileset.toSource {
      root = directory;
      fileset = sources directory;
    };
  withoutTests =
    directory:
    fileset.toSource {
      root = directory;
      fileset = fileset.difference (sources directory) (fileset.fileFilter isTest directory);
    };

  # Blood's cache isn't kept: one from the library or another tool saves a 3-second build nothing.
  workspace = name: packages: members: {
    nativeBuildInputs = [ blood ];
    env.BLOOD_OFFLINE = "1";
    unpackPhase = ''
      runHook preUnpack
      export BLOOD_CACHE_DIR="$NIX_BUILD_TOP/blood-cache" BLOOD_JOBS="$NIX_BUILD_CORES"
      mkdir tools
      cd tools
      echo 'Workspace { members: ["*"] }' >workspace.blood
      ${lib.concatStrings (
        lib.mapAttrsToList (member: source: ''
          cp -r --no-preserve=mode ${source} ${member}
        '') members
      )}
      ${lib.concatMapStrings (package: ''
        cp -r --no-preserve=mode ${blood.packages}/pkg/${package} ${package}
        find ${package} -name '*_tests.blood' -delete
        # A build can't fetch, so Blood's package becomes another member of the workspace.
        substituteInPlace ${name}/package.blood \
          --replace-fail 'name: "${package}", source: .Blood' 'name: "${package}"'
      '') packages}
      cd ${name}
      runHook postUnpack
    '';
  };

  testPhase = ''
    # Only this package: Blood's own packages are in the workspace too and have findings.
    find src -name '*.blood' -exec blood lint {} + | tee lint.log
    grep -qF 'ok: 0 lint findings' lint.log
    blood test
  '';

  membersOf =
    libraries:
    {
      kit = withoutTests ./.;
    }
    // lib.listToAttrs (map (library: lib.nameValuePair library.name library.source) libraries);

  buildLibrary =
    {
      pname,
      directory,
      description,
    }:
    stdenvNoCC.mkDerivation (
      workspace pname [ ] (membersOf [ ] // { ${pname} = withTests directory; })
      // {
        name = pname;
        buildPhase = testPhase;
        installPhase = ''
          cp -r . "$out"
        '';
        passthru.source = withoutTests directory;
        meta = {
          inherit description;
          inherit (blood.meta) platforms;
        };
      }
    );

  buildTool =
    {
      pname,
      directory,
      description,
      runtimeInputs ? [ ],
      runtimeEnv ? { },
      libraries ? [ ],
      passesArguments ? false,
      # Callers read how it ended from the last line of stdout, so a refused command line prints
      # `FAILED usage <reason>` there instead of a JSON error.
      endsWithVerdict ? false,
      # Blood's own packages that package.blood takes with `source: .Blood`.
      packages ? [ ],
      # More checks for passthru.tests, given the built tool.
      tests ? _: { },
    }:
    let
      wrapping =
        lib.optionals (runtimeInputs != [ ]) [
          "--prefix"
          "PATH"
          ":"
          (lib.makeBinPath runtimeInputs)
        ]
        ++ lib.concatLists (
          lib.mapAttrsToList (name: value: [
            "--set"
            name
            "${value}"
          ]) runtimeEnv
        );
      tool = stdenvNoCC.mkDerivation (
        workspace pname packages (membersOf libraries // { ${pname} = withoutTests directory; })
        // {
          name = pname;
          nativeBuildInputs = [
            blood
            makeBinaryWrapper
          ];
          buildPhase = ''
            runHook preBuild
            blood build -o "$NIX_BUILD_TOP/tool"
            runHook postBuild
          '';
          installPhase = ''
            runHook preInstall
            install -Dm755 "$NIX_BUILD_TOP/tool" "$out/bin/${pname}"
            ${lib.optionalString (wrapping != [ ]) ''
              wrapProgram "$out/bin/${pname}" ${lib.escapeShellArgs wrapping}
            ''}
            runHook postInstall
          '';
          passthru.tests = tests tool // {
            unit = stdenvNoCC.mkDerivation (
              workspace pname packages (membersOf libraries // { ${pname} = withTests directory; })
              // {
                name = "${pname}-tests";
                nativeBuildInputs = [
                  blood
                  jq
                ];
                buildPhase = ''
                  ${testPhase}
                  ${lib.optionalString (!passesArguments) ''
                    bash ${./standard.sh} ${lib.getExe tool} ${lib.optionalString endsWithVerdict "verdict"}
                  ''}
                '';
                installPhase = ''touch "$out"'';
              }
            );
          };
          meta = {
            inherit description;
            inherit (blood.meta) platforms;
            mainProgram = pname;
          };
        }
      );
    in
    tool;
in
stdenvNoCC.mkDerivation (
  workspace "kit" [ ] { kit = withTests ./.; }
  // {
    name = "blood-kit";
    buildPhase = testPhase;
    installPhase = ''
      cp -r . "$out"
    '';
    passthru = { inherit buildLibrary buildTool; };
    meta = {
      description = "Shared library and Nix builder for our Blood command-line tools";
      inherit (blood.meta) platforms;
    };
  }
)
