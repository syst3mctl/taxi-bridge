// All settings come from environment variables (set them on the usectl pod
// with `usectl machines envs <machine> <pod> KEY=value`, and protect the
// secret ones with `usectl machines envs protect`).

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable ${name}`);
  return v;
}

export function loadConfig(env = process.env) {
  const get = (k, d) => (env[k] === undefined || env[k] === "" ? d : env[k]);
  return {
    port: Number(get("PORT", "8080")),
    // Shared secret the AI Caller sends in the X-Bridge-Key header.
    bridgeApiKey: get("BRIDGE_API_KEY"),
    // Firebase project: myride-staging first, myride-459114 for production.
    firebaseProjectId: get("FIREBASE_PROJECT_ID"),
    // Service account JSON (whole file content) of that project.
    firebaseServiceAccountJson: get("FIREBASE_SERVICE_ACCOUNT_JSON"),
    // RTDB URL, e.g. https://myride-staging-default-rtdb.firebaseio.com
    firebaseDatabaseUrl: get("FIREBASE_DATABASE_URL"),
    // Web API key of the Firebase project (public, used to sign in the bot).
    firebaseWebApiKey: get("FIREBASE_WEB_API_KEY"),
    // Where the callables live. The admin panel calls us-central1.
    functionsBaseUrl: get(
      "FUNCTIONS_BASE_URL",
      env.FIREBASE_PROJECT_ID
        ? `https://us-central1-${env.FIREBASE_PROJECT_ID}.cloudfunctions.net`
        : undefined,
    ),
    // Firebase Auth uid the bridge acts as. It gets the custom claim role=admin
    // so adminCreateTrip / adminCancelTrip accept it.
    botUid: get("BOT_UID", "ai-caller-bot"),
    // Google Geocoding API key (address -> coordinates).
    googleMapsApiKey: get("GOOGLE_MAPS_API_KEY"),
    // Pickup times are spoken and read in this timezone.
    serviceTimezone: get("SERVICE_TIMEZONE", "America/New_York"),
    // Bias geocoding to the service area.
    geocodeRegion: get("GEOCODE_REGION", "us"),
    geocodeBounds: get("GEOCODE_BOUNDS", ""), // "swLat,swLng|neLat,neLng"

    // --- Text messages (optional; see README "Text messages") ---
    // OpenAI-compatible LLM. usectl's ai addon provides these two.
    aiBaseUrl: get("AI_BASE_URL"),
    aiApiKey: get("AI_API_KEY"),
    aiModel: get("AI_MODEL", "qwen3-14b"),
    twilioAccountSid: get("TWILIO_ACCOUNT_SID"),
    twilioAuthToken: get("TWILIO_AUTH_TOKEN"),
    // The webhook address exactly as entered in Twilio. It is part of what
    // Twilio signs, so it is configured instead of guessed from the request
    // (behind a proxy the request looks like http).
    smsWebhookUrl: get("SMS_WEBHOOK_URL"),
    // Only phones starting with one of these get an answer.
    smsAllowedPrefixes: get("SMS_ALLOWED_PREFIXES", "+1").split(",").map((s) => s.trim()).filter(Boolean),
    // Number customers are told to call when texting cannot help.
    smsHelpPhone: get("SMS_HELP_PHONE", "(845) 843-5555"),
    smsBrand: get("SMS_BRAND", "My Driver"),
  };
}

export function assertConfig(cfg) {
  const missing = [];
  for (const k of [
    "bridgeApiKey",
    "firebaseProjectId",
    "firebaseServiceAccountJson",
    "firebaseDatabaseUrl",
    "firebaseWebApiKey",
    "functionsBaseUrl",
    "googleMapsApiKey",
  ]) {
    if (!cfg[k]) missing.push(k);
  }
  if (missing.length) {
    throw new Error(`Missing configuration: ${missing.join(", ")}`);
  }
}

// The conversation needs the LLM; receiving real texts also needs Twilio.
// Missing settings only switch texting off: phone calls must keep working.
export function smsMissing(cfg) {
  return {
    agent: ["aiBaseUrl", "aiApiKey"].filter((k) => !cfg[k]),
    twilio: ["twilioAccountSid", "twilioAuthToken", "smsWebhookUrl"].filter((k) => !cfg[k]),
  };
}

export { required };
