{
  lib,
  isHome,
  extraRules ? { },
}:
let
  homeSkills = [
    "agent-github"
    "agent-mail"
    "agent-vault"
    "audio-transcribe"
    "fal"
    "game-stream"
    "neon-image"
    "night-shift"
    "sandbox-games"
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

  stripFrontmatter =
    text:
    let
      lines = lib.splitString "\n" text;
      hasFrontmatter = lines != [ ] && lib.head lines == "---";
      rest = lib.tail lines;
      closingIndex = lib.lists.findFirstIndex (line: line == "---") null rest;
      afterClosing = lib.drop (closingIndex + 1) rest;
      firstContent = lib.lists.findFirstIndex (line: line != "") (lib.length afterClosing) afterClosing;
    in
    if hasFrontmatter && closingIndex != null then
      lib.concatStringsSep "\n" (lib.drop firstContent afterClosing)
    else
      text;

  baseRules = [
    {
      name = "worktrees";
      path = ./claude/rules/worktrees.md;
    }
  ]
  ++ lib.optionals isHome [
    {
      name = "agent-github";
      path = ./claude/rules/agent-github.md;
    }
    {
      name = "agent-mail";
      path = ./claude/rules/agent-mail.md;
    }
    {
      name = "fal";
      path = ./claude/rules/fal.md;
    }
    {
      name = "games";
      path = ./claude/rules/games.md;
    }
    {
      name = "host-switch";
      path = ./claude/rules/host-switch.md;
    }
    {
      name = "orca-restart";
      path = ./claude/rules/orca-restart.md;
    }
  ]
  ++ [
    {
      name = "agent-team";
      path = ./claude/rules/agent-team.md;
    }
    {
      name = "dev-bin";
      path = ./claude/rules/dev-bin.md;
    }
    {
      name = "documentation";
      path = ./claude/rules/documentation.md;
    }
    {
      name = "git-push";
      path = ./claude/rules/git-push.md;
    }
    {
      name = "languages";
      path = ./claude/rules/languages.md;
    }
    {
      name = "local-models";
      path = ./claude/rules/local-models.md;
    }
    {
      name = "media";
      path = ./claude/rules/media.md;
    }
    {
      name = "nix-run";
      path = ./claude/rules/nix-run.md;
    }
    {
      name = "rust";
      path = ./claude/rules/rust.md;
    }
    {
      name = "sandbox-display";
      path = ./claude/rules/sandbox-display.md;
    }
    {
      name = "sandbox-previews";
      path = ./claude/rules/sandbox-previews.md;
    }
    {
      name = "tool-output";
      path = ./claude/rules/tool-output.md;
    }
  ];

  duplicateRuleNames = lib.intersectLists (map (rule: rule.name) baseRules) (
    lib.attrNames extraRules
  );
  extraRuleList = lib.mapAttrsToList (name: path: { inherit name path; }) extraRules;
  allRules =
    assert lib.assertMsg (
      duplicateRuleNames == [ ]
    ) "duplicate agent instruction rules: ${lib.concatStringsSep ", " duplicateRuleNames}";
    baseRules ++ extraRuleList;

  baseContext = builtins.readFile ./agent-instructions.md;
  rulesContext = lib.concatMapStringsSep "\n" (
    rule: stripFrontmatter (builtins.readFile rule.path)
  ) allRules;
in
{
  inherit baseContext;

  context = baseContext + "\n" + rulesContext;

  claudeRules = builtins.listToAttrs (map (rule: lib.nameValuePair rule.name rule.path) allRules);

  antigravityRules = builtins.listToAttrs (
    map (rule: lib.nameValuePair rule.name (stripFrontmatter (builtins.readFile rule.path))) allRules
  );

  inherit skills stripFrontmatter;

  # One entry per skill, so a feature can add its own next to them. The names come from the
  # source tree, since reading the filtered copy fails under `nix flake check --no-build`.
  skillSet = lib.mapAttrs (name: _: skills + "/${name}") (
    lib.filterAttrs (name: type: type == "directory" && (isHome || !lib.elem name homeSkills)) (
      builtins.readDir ./claude/skills
    )
  );
}
