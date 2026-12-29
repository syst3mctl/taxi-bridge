import { loadConfig, assertConfig, smsMissing } from "./config.js";
import { createFirebase } from "./firebase.js";
import { createGeocoder } from "./geocode.js";
import { createHandlers } from "./handlers.js";
import { createApp } from "./app.js";
import { createLlm } from "./sms/llm.js";
import { createTwilio } from "./sms/twilio.js";
import { createAgent } from "./sms/agent.js";
import { createInbox, createSimulator } from "./sms/inbox.js";

const cfg = loadConfig();
assertConfig(cfg);

const firebase = createFirebase(cfg);
const handlers = createHandlers({
  firebase,
  geocode: createGeocoder(cfg),
  timeZone: cfg.serviceTimezone,
});

const missing = smsMissing(cfg);
const sms = {};
if (!missing.agent.length) {
  const agent = createAgent({ handlers, chat: createLlm(cfg), timeZone: cfg.serviceTimezone, brand: cfg.smsBrand, helpPhone: cfg.smsHelpPhone });
  const sessions = firebase.smsSessions;
  sms.simulate = createSimulator({ agent, sessions });
  if (!missing.twilio.length) {
    sms.twilio = { accountSid: cfg.twilioAccountSid, authToken: cfg.twilioAuthToken, webhookUrl: cfg.smsWebhookUrl };
    sms.inbox = createInbox({ agent, sessions, send: createTwilio(cfg).send, allowedPrefixes: cfg.smsAllowedPrefixes, helpPhone: cfg.smsHelpPhone, brand: cfg.smsBrand });
  }
  const cleanUp = () => (sms.inbox ? sms.inbox.cleanUp() : sessions.deleteOlderThan(Date.now() - 24 * 60 * 60 * 1000))
    .catch((err) => console.error(`[sms] clean-up failed: ${err.message}`));
  setInterval(cleanUp, 60 * 60 * 1000).unref();
  cleanUp();
}

const server = createApp({ handlers, bridgeApiKey: cfg.bridgeApiKey, sms }).listen(cfg.port, () => {
  console.log(`[bridge] listening on :${cfg.port} (project ${cfg.firebaseProjectId})`);
  const off = [...missing.agent, ...missing.twilio];
  console.log(`[sms] receiving texts: ${sms.inbox ? "on" : `off (missing ${off.join(", ")})`}; simulator: ${sms.simulate ? "on" : "off"}`);
});

// A redeploy must not swallow a text that is being answered.
process.on("SIGTERM", async () => {
  server.close();
  await Promise.race([sms.inbox?.idle(), new Promise((r) => setTimeout(r, 25_000))]);
  process.exit(0);
});
