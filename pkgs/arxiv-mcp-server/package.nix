{
  coreutils,
  fetchFromGitHub,
  lib,
  python3Packages,
  writeShellApplication,
}:

let
  # This release needs MCP 1.27 or newer within 1.x, and the stable package set has 2.x.
  mcp = python3Packages.mcp.overridePythonAttrs (
    finalAttrs: _: {
      version = "1.27.0";
      src = fetchFromGitHub {
        owner = "modelcontextprotocol";
        repo = "python-sdk";
        tag = "v${finalAttrs.version}";
        hash = "sha256-qvbGyF0PVC626yCgUqOYmA1zOmvI3/bC7l7HhfOtKH8=";
      };
      dependencies =
        with python3Packages;
        [
          anyio
          httpx
          httpx-sse
          jsonschema
          pydantic
          pydantic-settings
          pyjwt
          python-multipart
          sse-starlette
          starlette
          typing-extensions
          typing-inspection
          uvicorn
        ]
        ++ pyjwt.optional-dependencies.crypto;
      # The package set's test exclusions are written for 2.x.
      doCheck = false;
    }
  );
  server = python3Packages.buildPythonApplication {
    pname = "arxiv-mcp-server";
    version = "0.8.2";
    pyproject = true;

    src = fetchFromGitHub {
      owner = "blazickjp";
      repo = "arxiv-mcp-server";
      rev = "572e301bb3198962c025d5ed5e14becb86868daa";
      hash = "sha256-/PXckr/X5consyucgFmEggj6779eVXJEit3zoYD38W8=";
    };

    build-system = [ python3Packages.hatchling ];
    dependencies = [
      mcp
    ]
    ++ (with python3Packages; [
      aiofiles
      aiohttp
      anyio
      arxiv
      httpx
      lxml
      pydantic
      pydantic-settings
      pymupdf4llm
      python-dateutil
      python-dotenv
      requests
      sse-starlette
      starlette
      uvicorn
    ]);

    pythonImportsCheck = [ "arxiv_mcp_server" ];
  };
in
writeShellApplication {
  name = "arxiv-mcp-server";
  runtimeInputs = [ coreutils ];
  text = ''
    papers="''${XDG_DATA_HOME:-$HOME/.local/share}/arxiv-mcp-server/papers"
    umask 077
    mkdir -p -- "$papers"
    TRANSPORT=stdio exec ${server}/bin/arxiv-mcp-server --storage-path "$papers"
  '';
  meta = {
    description = "Search, download, and read arXiv papers over MCP";
    homepage = "https://github.com/blazickjp/arxiv-mcp-server";
    license = lib.licenses.asl20;
  };
}
