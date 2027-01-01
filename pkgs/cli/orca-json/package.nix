{ gawk, writeShellApplication }:
writeShellApplication {
  name = "orca-json";
  runtimeInputs = [ gawk ];
  text = builtins.readFile ./orca-json.sh;
}
