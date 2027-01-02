{
  blood-kit,
  nodejs-slim,
  runCommandCC,
}:
blood-kit.buildTool {
  pname = "gpu-undervolt";
  directory = ./.;
  description = "Read, verify or reset the home RTX 5090 undervolt";
  tests = tool: {
    driver =
      runCommandCC "gpu-undervolt-tests-driver"
        {
          nativeBuildInputs = [ nodejs-slim ];
          GPU_UNDERVOLT = "${tool}/bin/gpu-undervolt";
        }
        ''
          export FAKE_DRIVER="$PWD/fake-driver.so"
          $CC -std=c11 -Wall -Wextra -Werror -shared -fPIC ${./test/fake-driver.c} -o "$FAKE_DRIVER"
          node --test ${./test/test.mjs}
          touch "$out"
        '';
  };
}
