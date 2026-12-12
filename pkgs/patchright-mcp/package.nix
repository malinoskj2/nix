{
  buildNpmPackage,
  fetchFromGitHub,
  lib,
}:
# A seven-line shim that hands @playwright/mcp's own command surface to
# patchright-core, the patched playwright-core. Sign-up sites see the driver's
# CDP behaviour, so it is not interchangeable with stock playwright-mcp.
buildNpmPackage {
  pname = "patchright-mcp";
  version = "0.1.1";
  src = fetchFromGitHub {
    owner = "yibudak";
    repo = "patchright-mcp";
    rev = "c829d24786b1a10e6283dce1892cbae911fb52cf";
    hash = "sha256-f0i3wFO4P5LYRNsCxL4isnus4tReY/5uDwW/fwnzoeY=";
  };
  npmDepsHash = "sha256-ygNTdnfUD2DDKG+RwxyVkK/w1AnCs5pzNttZZizCY5M=";
  # The package's own postinstall downloads Chromium; sign-up flows pass
  # --executable-path to nixpkgs' Google Chrome instead.
  env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1";
  dontNpmBuild = true;
  meta = {
    description = "Drop-in stealth replacement for @playwright/mcp, powered by Patchright";
    mainProgram = "patchright-mcp";
    platforms = lib.platforms.linux;
  };
}
