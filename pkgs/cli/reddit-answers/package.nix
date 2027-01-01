{ blood-kit, curl }:
blood-kit.buildTool {
  pname = "reddit-answers";
  directory = ./.;
  description = "Ask Reddit Answers a question, signed out, over plain HTTP";
  runtimeInputs = [ curl ];
}
