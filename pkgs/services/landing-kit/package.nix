{ blood-kit, util-linux }:
(blood-kit.buildLibrary {
  pname = "landing";
  directory = ./.;
  description = "Shared library for the commands that land and switch";
}).overrideAttrs
  (old: {
    # The lock's tests wait with flock, as the tools do.
    nativeBuildInputs = old.nativeBuildInputs ++ [ util-linux ];
  })
