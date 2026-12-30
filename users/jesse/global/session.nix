{
  home = {
    language = {
      base = "en_US.UTF-8";
      time = "en_US.UTF-8";
    };
    sessionVariables = {
      LS_COLORS = "di=34:ex=35";
      PAGER = "less -R";
      SSH_ASKPASS_REQUIRE = "never";
      TERMINAL = "alacritty";
    };
    sessionPath = [
      "$HOME/.cargo/bin"
      "$HOME/.local/bin"
      "$HOME/scripts"
    ];
  };
}
