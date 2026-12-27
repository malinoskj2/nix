{
  aws-lc,
  cacert,
  chromium,
  fetchCrate,
  lib,
  makeBinaryWrapper,
  pkg-config,
  rustPlatform,
  zstd,
}:
rustPlatform.buildRustPackage (finalAttrs: {
  pname = "firecrawl-local";
  version = "0.1.1";

  src = fetchCrate {
    inherit (finalAttrs) pname version;
    hash = "sha256-XJFUTjVZjZ0FT3YD9ZZNtTqkLLlFwB3+H4ANkHZxVXQ=";
  };

  cargoHash = "sha256-aX5ratj+E3t2lG0iHTzjjlGl/FgA+4vFuHWabLPYXdI=";

  nativeBuildInputs = [
    makeBinaryWrapper
    pkg-config
  ];

  buildInputs = [
    aws-lc
    zstd
  ];

  doCheck = false;
  passthru.tests.unit = finalAttrs.finalPackage.overrideAttrs {
    doCheck = true;
    # reqwest's rustls verifier refuses to build a client without system CA certificates.
    nativeCheckInputs = [ cacert ];
  };

  # Search, blocked pages and Alexandria go to Firecrawl Cloud with an install ID unless the cloud
  # is off. JavaScript pages render in nixpkgs' Chromium behind Firecrawl's network guard.
  postInstall = ''
    wrapProgram $out/bin/firecrawl-local \
      --set-default FIRECRAWL_CLOUD off \
      --set-default FIRECRAWL_CHROME_PATH ${lib.getExe chromium}
  '';

  meta = {
    description = "Firecrawl's scrape, crawl and map engine and v2 API in one local binary";
    homepage = "https://github.com/firecrawl/firecrawl/tree/main/apps/local";
    license = lib.licenses.agpl3Only;
    mainProgram = "firecrawl-local";
    platforms = lib.platforms.linux;
  };
})
