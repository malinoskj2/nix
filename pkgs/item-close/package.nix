{
  jq,
  orca-json,
  writeShellApplication,
}:
writeShellApplication {
  name = "item-close";
  runtimeInputs = [
    jq
    orca-json
  ];
  text = builtins.readFile ./item-close.sh;
}
