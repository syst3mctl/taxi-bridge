import { createHmac, timingSafeEqual } from "node:crypto";

// X-Twilio-Signature: HMAC-SHA1 with the auth token over the webhook URL
// followed by every form field, sorted by name, as name + value.
export function twilioSignature(authToken, url, params) {
  const data = Object.keys(params).sort().reduce((acc, k) => acc + k + params[k], url);
  return createHmac("sha1", authToken).update(Buffer.from(data, "utf8")).digest("base64");
}

export function validSignature({ authToken, url, params, signature }) {
  const want = Buffer.from(twilioSignature(authToken, url, params));
  const got = Buffer.from(String(signature ?? ""));
  return want.length === got.length && timingSafeEqual(want, got);
}

const OPTED_OUT = 21610;

export function createTwilio(cfg, { fetchImpl = fetch } = {}) {
  const auth = `Basic ${Buffer.from(`${cfg.twilioAccountSid}:${cfg.twilioAuthToken}`).toString("base64")}`;
  return {
    // Returns false when the customer has opted out (Twilio refuses the text).
    async send({ from, to, body }) {
      const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${cfg.twilioAccountSid}/Messages.json`, {
        method: "POST",
        headers: { Authorization: auth, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ From: from, To: to, Body: body }),
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) return true;
      const err = await res.json().catch(() => ({}));
      if (err.code === OPTED_OUT) return false;
      throw new Error(`Twilio send failed: HTTP ${res.status} code ${err.code ?? "?"}`);
    },
  };
}
