export * from "./api/shared";
import { apiAppSession } from "./api/app-session";
import { apiSettingsEngine } from "./api/settings-engine";
import { apiProvidersProjects } from "./api/providers-projects";
import { apiPluginsMarket } from "./api/plugins-market";
import { apiBrowserWindowEvents } from "./api/browser-window-events";

export const api = {
  ...apiAppSession,
  ...apiSettingsEngine,
  ...apiProvidersProjects,
  ...apiPluginsMarket,
  ...apiBrowserWindowEvents,
};
