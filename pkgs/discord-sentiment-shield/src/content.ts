import { scorer } from "./scoring/default.ts";
import { DEFAULT_SETTINGS, SETTINGS_KEY, normalizeSettings } from "./settings.ts";
import { Shield } from "./shield.ts";

const shield = new Shield(document, (text) => scorer.score(text), { ...DEFAULT_SETTINGS });

browser.storage.onChanged.addListener((changes, area) => {
  const change = changes[SETTINGS_KEY];
  if (area === "local" && change !== undefined) shield.setSettings(normalizeSettings(change.newValue));
});

browser.storage.local
  .get(SETTINGS_KEY)
  .then((stored) => shield.setSettings(normalizeSettings(stored[SETTINGS_KEY])))
  .catch(() => undefined)
  .finally(() => shield.start());
