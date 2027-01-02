{
  gawk,
  lib,
  writeShellApplication,
}:
writeShellApplication {
  name = "orca-json";
  runtimeInputs = [ gawk ];
  text = builtins.readFile ./orca-json.sh;
  meta = {
    description = "Run an Orca command and print its JSON without Electron's startup noise";
    platforms = lib.platforms.linux;
  };
}
