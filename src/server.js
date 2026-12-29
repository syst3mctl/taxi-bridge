import { loadConfig, assertConfig } from "./config.js";
import { createFirebase } from "./firebase.js";
import { createGeocoder } from "./geocode.js";
import { createHandlers } from "./handlers.js";
import { createApp } from "./app.js";

const cfg = loadConfig();
assertConfig(cfg);

const handlers = createHandlers({
  firebase: createFirebase(cfg),
  geocode: createGeocoder(cfg),
  timeZone: cfg.serviceTimezone,
});

createApp({ handlers, bridgeApiKey: cfg.bridgeApiKey }).listen(cfg.port, () => {
  console.log(`[bridge] listening on :${cfg.port} (project ${cfg.firebaseProjectId})`);
});
