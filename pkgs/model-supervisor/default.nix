{
  lib,
  nodejs-slim_24,
  runCommandCC,
}:
runCommandCC "model-supervisor-linux.node" { } ''
  $CC -shared -fPIC -O2 -Wall -Wextra -Werror \
    -I${lib.getDev nodejs-slim_24}/include/node ${./native.c} -o "$out"
''
