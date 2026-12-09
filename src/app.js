import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { ToolError } from "./handlers.js";

function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && timingSafeEqual(x, y);
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) throw new ToolError(413, "too_large", "Request body too large.");
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ToolError(400, "bad_json", "Body must be JSON.");
  }
}

export function createApp({ handlers, bridgeApiKey, log = console }) {
  const routes = {
    "/tools/quote": handlers.quote,
    "/tools/create-trip": handlers.createTrip,
    "/tools/trip-status": handlers.tripStatus,
    "/tools/cancel-trip": handlers.cancelTrip,
    "/tools/change-trip": handlers.changeTrip,
  };

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    if (req.method === "GET" && url.pathname === "/healthz") return send(res, 200, { ok: true });

    const handler = routes[url.pathname];
    if (!handler) return send(res, 404, { error: "not_found" });
    if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed" });

    const key = req.headers["x-bridge-key"] ?? (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    if (!bridgeApiKey || !safeEqual(key, bridgeApiKey)) return send(res, 401, { error: "unauthorized" });

    const started = Date.now();
    try {
      const body = await readJson(req);
      const out = await handler(body);
      log.info?.(`[bridge] ${url.pathname} ok ${Date.now() - started}ms`);
      return send(res, 200, { ok: true, ...out });
    } catch (err) {
      if (err instanceof ToolError) {
        log.info?.(`[bridge] ${url.pathname} ${err.code}`);
        // Business outcomes ("address not found", "no active trip") go back as
        // HTTP 200 with ok:false, so the voice agent reads the message instead
        // of treating the call as a broken tool. The original status is kept.
        return send(res, 200, { ok: false, error: err.code, status: err.status, message: err.message });
      }
      log.error?.(`[bridge] ${url.pathname} failed: ${err.message}`);
      return send(res, 502, {
        ok: false,
        error: err.code ?? "upstream_error",
        message: "Something went wrong on our side. Apologise and offer to connect the caller to a dispatcher.",
      });
    }
  });
}
