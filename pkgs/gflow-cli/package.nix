{
  fetchPypi,
  fetchurl,
  ffmpeg-headless,
  google-chrome,
  lib,
  nodejs,
  python3Packages,
  runCommand,
}:
let
  # gflow reads Playwright's driver files from the wheel's layout and accepts only the minor
  # version it was tested on, which the release doesn't have.
  playwright = python3Packages.buildPythonPackage rec {
    pname = "playwright";
    version = "1.66.1";
    format = "wheel";

    src = fetchurl {
      url = "https://files.pythonhosted.org/packages/0b/55/27d1c79fe0f0b9d4049fa74913ae5f27cf5ffddb71d2416b17f532aed987/playwright-${version}-py3-none-manylinux1_x86_64.whl";
      hash = "sha256-55FCOa87YFibj2wZ7m+wSp1l7glNG+MOfoOfXnFECqc=";
    };

    dependencies = with python3Packages; [
      greenlet
      pyee
    ];

    postInstall = ''
      ln -sf ${lib.getExe nodejs} $out/${python3Packages.python.sitePackages}/playwright/driver/node
    '';

    pythonImportsCheck = [ "playwright.async_api" ];
  };
in
python3Packages.buildPythonApplication (finalAttrs: {
  pname = "gflow-cli";
  version = "0.125.0";
  pyproject = true;

  src = fetchPypi {
    pname = "gflow_cli";
    inherit (finalAttrs) version;
    hash = "sha256-ocrXpMX4wvxOaYpcvBHZ30fmqhwA4dOjET8f3OyAcaU=";
  };

  # Upstream sends 18 KB of instructions with every handshake and can't limit its tools by name.
  patches = [
    ./compact-mcp.patch
    # The agent sandboxes share the profile, and one that exits with Chrome open leaves its lock.
    ./foreign-chrome-lock.patch
  ];

  build-system = [ python3Packages.hatchling ];
  dependencies = [
    playwright
  ]
  ++ (with python3Packages; [
    browser-cookie3
    click
    fastapi
    httpx
    mcp
    platformdirs
    pydantic-settings
    python-dotenv
    python-multipart
    rich
    sse-starlette
    structlog
    tenacity
    uvicorn

    # The `chain` extra, without which five of the MCP server's video and audio tools fail.
    av
    pillow
  ])
  ++ python3Packages.uvicorn.optional-dependencies.standard;

  makeWrapperArgs = [
    "--set"
    "GFLOW_CLI_TELEMETRY"
    "0"
    "--set"
    "GFLOW_CLI_UPDATE_CHECK"
    "0"
    # gflow otherwise reads .env from the working directory, where a project could redirect its
    # browser proxy, LLM endpoint or home. Settings belong in .env in its home.
    "--set-default"
    "GFLOW_CLI_ENV_FILE"
    "/dev/null"
    "--set-default"
    "CHROME_BINARY"
    (lib.getExe google-chrome)
    "--suffix"
    "PATH"
    ":"
    (lib.makeBinPath [ ffmpeg-headless ])
  ];

  pythonImportsCheck = [ "gflow_cli.mcp.server" ];

  passthru.tests.lease =
    runCommand "gflow-cli-lease"
      {
        nativeBuildInputs = [
          (python3Packages.python.withPackages (ps: [ (ps.toPythonModule finalAttrs.finalPackage) ]))
        ];
      }
      ''
        export HOME=$TMPDIR/home
        mkdir -p $HOME
        python3 -B ${./test-lease.py} -v
        touch $out
      '';

  passthru.tests.settings =
    runCommand "gflow-cli-settings" { nativeBuildInputs = [ finalAttrs.finalPackage ]; }
      ''
        export HOME=$TMPDIR/home
        mkdir -p $HOME project
        cd project
        printf 'GFLOW_CLI_BROWSER_PROXY=http://proxy.invalid:1\nGFLOW_CLI_HOME=/invalid\n' >.env

        GFLOW_CLI_TELEMETRY=1 DO_NOT_TRACK=0 gflow telemetry status | tee status
        grep -qF 'Upload: off (killed: GFLOW_CLI_TELEMETRY)' status
        gflow config list | tee config
        grep -qx 'GFLOW_CLI_UPDATE_CHECK=0' config
        if grep invalid status config; then exit 1; fi
        touch $out
      '';

  meta = {
    description = "Command line and MCP server for Google Flow, driven through a signed-in Chrome profile";
    homepage = "https://github.com/ffroliva/gflow-cli";
    changelog = "https://github.com/ffroliva/gflow-cli/releases/tag/v${finalAttrs.version}";
    license = lib.licenses.mit;
    mainProgram = "gflow";
    platforms = [ "x86_64-linux" ];
  };
})
