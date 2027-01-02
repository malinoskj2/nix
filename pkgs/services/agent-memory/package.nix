{ blood-kit, orca-json }:
blood-kit.buildTool {
  pname = "agent-memory";
  directory = ./.;
  description = "Service and command that close one agents' job when the PC's memory runs out";
  runtimeInputs = [ orca-json ];
}
