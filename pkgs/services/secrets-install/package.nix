{
  blood-kit,
  coreutils,
  jq,
  sops,
  systemd,
  yq-go,
}:
blood-kit.buildTool {
  pname = "secrets-install";
  directory = ./.;
  description = "Deploy the secrets a host declares and its encrypted file holds, and withdraw the rest";
  runtimeInputs = [
    coreutils
    jq
    sops
    systemd
    yq-go
  ];
}
