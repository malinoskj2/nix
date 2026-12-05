{
  const loadTohruContext = {
    observe() {
      Services.obs.removeObserver(this, "browser-delayed-startup-finished");
      if (Services.dirsvc.get("ProfD", Ci.nsIFile).leafName !== @profile@) return;
      const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
      const xpi = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
      xpi.initWithPath(@xpi@);
      // Reinstall the exact store XPI each launch; ordinary extension signing stays enabled.
      AddonManager.installTemporaryAddon(xpi).catch(error => Cu.reportError(error));
    },
  };
  Services.obs.addObserver(loadTohruContext, "browser-delayed-startup-finished");
}
