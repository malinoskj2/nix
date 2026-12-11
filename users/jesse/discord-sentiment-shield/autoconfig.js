{
  Services.io
    .getProtocolHandler("resource")
    .QueryInterface(Ci.nsIResProtocolHandler)
    .setSubstitution("discord-sentiment-shield", Services.io.newURI("file://@extensionDir@/"));
  // The add-on manager starts after AutoConfig runs. maybeInstallBuiltinAddon reinstalls only
  // when the version changes; the substitution above points every start at the current build.
  const installDiscordSentimentShield = () => {
    Services.obs.removeObserver(installDiscordSentimentShield, "final-ui-startup");
    const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
    AddonManager.maybeInstallBuiltinAddon(
      "@addonId@",
      "@version@",
      "resource://discord-sentiment-shield/",
    ).catch((error) => Cu.reportError(error));
  };
  Services.obs.addObserver(installDiscordSentimentShield, "final-ui-startup");
}
