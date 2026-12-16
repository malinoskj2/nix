{ lib, isHome }:
let
  homeSkills = [
    "agent-github"
    "agent-mail"
    "agent-vault"
    "audio-transcribe"
    "fal"
    "game-stream"
    "gpu"
    "nix-land"
    "qwen-prompt"
    "qwen-uncensored-prompt"
    "youtube-video-summary"
  ];
  skills =
    if isHome then
      ./claude/skills
    else
      builtins.path {
        name = "skills";
        path = ./claude/skills;
        filter =
          path: _: !(dirOf path == toString ./claude/skills && lib.elem (baseNameOf path) homeSkills);
      };
in
{
  context = lib.concatMapStringsSep "\n" builtins.readFile (
    [ ./claude/rules/worktrees.md ]
    ++ lib.optionals isHome [
      ./claude/rules/agent-github.md
      ./claude/rules/agent-mail.md
      ./claude/rules/fal.md
      ./claude/rules/gpu.md
      ./claude/rules/host-switch.md
      ./claude/rules/orca-restart.md
    ]
    ++ [
      ./claude/rules/agent-team.md
      ./claude/rules/dev-bin.md
      ./claude/rules/documentation.md
      ./claude/rules/git-push.md
      ./claude/rules/languages.md
      ./claude/rules/local-models.md
      ./claude/rules/media.md
      ./claude/rules/nix-run.md
      ./claude/rules/sandbox-display.md
      ./claude/rules/sandbox-previews.md
      ./claude/rules/tool-output.md
    ]
  );

  inherit skills;

  # One entry per skill, so a feature can add its own next to them.
  skillSet = lib.mapAttrs (name: _: skills + "/${name}") (
    lib.filterAttrs (_: type: type == "directory") (builtins.readDir skills)
  );
}
