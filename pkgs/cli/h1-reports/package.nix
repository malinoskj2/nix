{ blood-kit, curl }:
blood-kit.buildTool {
  pname = "h1-reports";
  directory = ./.;
  description = "Export publicly disclosed HackerOne Hacktivity reports to Markdown";
  runtimeInputs = [ curl ];
}
