{
  fetchFromGitHub,
  fetchPypi,
  lib,
  python3Packages,
}:

let
  jupyter-mimetypes = python3Packages.buildPythonPackage rec {
    pname = "jupyter_mimetypes";
    version = "0.3.0";
    format = "wheel";
    src = fetchPypi {
      inherit pname version format;
      dist = "py3";
      python = "py3";
      hash = "sha256-KlvkZTCmRsOhvniaIPz/8ecsYywbHKXTamTwQ12dKvE=";
    };
    dependencies = with python3Packages; [
      ipython
      typing-extensions
    ];
  };

  # The release's metadata pins this exact version; its sdist isn't published.
  jupyter-kernel-client = python3Packages.buildPythonPackage rec {
    pname = "jupyter_kernel_client";
    version = "0.9.0";
    format = "wheel";
    src = fetchPypi {
      inherit pname version format;
      dist = "py3";
      python = "py3";
      hash = "sha256-d6y48vc42XYl1r0B7ozyHE1ZeQt7pGQQhxLbOHBBbyA=";
    };
    dependencies = [
      jupyter-mimetypes
    ]
    ++ (with python3Packages; [
      jupyter-client
      jupyter-core
      requests
      traitlets
      typing-extensions
      websocket-client
    ]);
    pythonImportsCheck = [ "jupyter_kernel_client" ];
  };
in
python3Packages.buildPythonApplication (finalAttrs: {
  pname = "colab-cli";
  version = "0.8.1";
  pyproject = true;

  src = fetchFromGitHub {
    owner = "googlecolab";
    repo = "google-colab-cli";
    tag = "v${finalAttrs.version}";
    hash = "sha256-ANGYG4zZcP8ILxQlDUQiPvBZ4v8DbEzv5whrKvzR/SM=";
  };

  env.SETUPTOOLS_SCM_PRETEND_VERSION = finalAttrs.version;

  build-system = with python3Packages; [
    hatch-vcs
    hatchling
  ];

  dependencies = [
    jupyter-kernel-client
  ]
  ++ (with python3Packages; [
    click
    filelock
    google-auth
    google-auth-oauthlib
    html2text
    keyring
    nbformat
    packaging
    prompt-toolkit
    pydantic
    pygments
    requests
    rich
    typer
    typing-extensions
    websocket-client
  ]);

  doCheck = false;
  passthru.tests.unit = finalAttrs.finalPackage.overrideAttrs {
    doInstallCheck = true;
    nativeInstallCheckInputs = with python3Packages; [
      pytest-mock
      pytestCheckHook
    ];

    # These test the repository's release tooling in tools/, which needs git repositories.
    disabledTestPaths = [ "tests/test_notices_tool.py" ];

    preCheck = ''
      export HOME=$(mktemp -d)
    '';
  };

  pythonImportsCheck = [ "colab_cli" ];

  meta = {
    description = "Google's command line interface for Colab runtimes";
    homepage = "https://github.com/googlecolab/google-colab-cli";
    license = lib.licenses.asl20;
    mainProgram = "colab";
  };
})
