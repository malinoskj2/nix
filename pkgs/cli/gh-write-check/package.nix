{ blood-kit }:
blood-kit.buildTool {
  pname = "gh-write-check";
  directory = ./.;
  description = "Refuse gh commands that write commits to GitHub past the Betterleaks push gate";
}
