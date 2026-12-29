// Between Twilio and the agent: order, duplicates, limits, memory.
//
// One conversation is handled at a time per phone, and texts sent in quick
// succession are answered together. The queue is in memory, so the bridge must
// run as a single pod.

import { newSession } from "./agent.js";
import { smsText } from "./text.js";

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // after this a text starts afresh
const KEEP_MS = 24 * 60 * 60 * 1000; // after this the texts are deleted
const HOUR_MS = 60 * 60 * 1000;
const MAX_TEXTS_PER_HOUR = 40;
const MAX_TEXT_LENGTH = 1000;

export function createInbox({ agent, sessions, send, allowedPrefixes = ["+1"], helpPhone, brand, quietMs = 2500, now = Date.now, log = console }) {
  const queues = new Map(); // phone -> { items, done }
  const recent = new Map(); // phone -> times of its texts in the last hour
  const seenSids = new Map(); // MessageSid -> time
  const tail = (phone) => `...${phone.slice(-4)}`; // logs never hold a full number or a text

  async function loadSession(phone) {
    const s = await sessions.get(phone);
    return s && now() - s.updatedAt < SESSION_TTL_MS ? s : newSession();
  }

  async function turn(phone, items) {
    const session = await loadSession(phone);
    items = items.filter((m) => !m.sid || !session.sids.includes(m.sid));
    if (!items.length) return null;
    const first = !session.history.length;
    let reply = await agent.respond(session, items, phone);
    if (first) reply = smsText(`${brand}: ${reply}\nReply STOP to opt out.`, 520);
    session.sids = [...session.sids, ...items.map((m) => m.sid).filter(Boolean)].slice(-20);
    // Saved before sending: a booking made in this turn must be remembered
    // even if the text about it fails.
    await sessions.set(phone, session);
    const delivered = await send({ from: items[0].to, to: phone, body: reply });
    if (session.offer) {
      session.offer.sentAt = delivered === false ? 0 : now();
      await sessions.set(phone, session);
    }
    return reply;
  }

  async function drain(phone, q) {
    try {
      while (q.items.length) {
        let n;
        do {
          n = q.items.length;
          await new Promise((r) => setTimeout(r, quietMs));
        } while (q.items.length > n);
        const items = q.items.splice(0);
        const started = now();
        try {
          await turn(phone, items);
          log.info?.(`[sms] ${tail(phone)} answered ${items.length} text(s) in ${now() - started}ms`);
        } catch (err) {
          log.error?.(`[sms] ${tail(phone)} not answered: ${err.message}`);
        }
      }
    } finally {
      queues.delete(phone);
    }
  }

  function overLimit(phone) {
    const t = now();
    const times = (recent.get(phone) ?? []).filter((x) => t - x < HOUR_MS);
    times.push(t);
    recent.set(phone, times);
    return times.length - MAX_TEXTS_PER_HOUR;
  }

  // Takes one verified Twilio webhook and returns at once; the answer is sent
  // later as its own text, because the model is slower than Twilio waits.
  function receive(p) {
    const phone = String(p.From ?? "");
    const text = String(p.Body ?? "").trim().slice(0, MAX_TEXT_LENGTH);
    const type = String(p.OptOutType ?? "").toUpperCase();
    // Twilio has already answered STOP and HELP itself. START also covers the
    // word "yes", which here is usually an answer to our question.
    if (type === "STOP" || type === "HELP") return "handled_by_twilio";
    if (type === "START" && !/^y/i.test(text)) return "handled_by_twilio";
    if (!allowedPrefixes.some((x) => phone.startsWith(x)) || !/^\+\d{8,15}$/.test(phone)) return "not_allowed";
    if (p.MessageSid) {
      if (seenSids.has(p.MessageSid)) return "duplicate";
      seenSids.set(p.MessageSid, now());
    }
    const over = overLimit(phone);
    if (over > 0) {
      if (over === 1) send({ from: p.To, to: phone, body: `We got too many texts from you. Please call ${helpPhone}.` }).catch((err) => log.error?.(`[sms] ${tail(phone)} ${err.message}`));
      return "over_limit";
    }
    const item = { text: text || "[picture or empty message, which cannot be read]", at: now(), sid: p.MessageSid, to: p.To };
    let q = queues.get(phone);
    if (q) q.items.push(item);
    else {
      q = { items: [item] };
      queues.set(phone, q);
      q.done = drain(phone, q);
    }
    return "queued";
  }

  async function cleanUp() {
    const t = now();
    for (const [sid, at] of seenSids) if (t - at > HOUR_MS) seenSids.delete(sid);
    for (const [phone, times] of recent) if (t - times[times.length - 1] > HOUR_MS) recent.delete(phone);
    return sessions.deleteOlderThan(t - KEEP_MS);
  }

  const idle = () => Promise.all([...queues.values()].map((q) => q.done));

  return { receive, cleanUp, idle };
}

// For testing the conversation without Twilio: same agent and memory, but the
// reply is returned instead of sent.
export function createSimulator({ agent, sessions, now = Date.now }) {
  return async function simulate(body) {
    const phone = String(body.from ?? "");
    const text = String(body.text ?? "").trim().slice(0, MAX_TEXT_LENGTH);
    if (!/^\+\d{8,15}$/.test(phone) || !text) return { error: "Send from (+E.164) and text." };
    const key = `test${phone}`; // never mixes with the real conversation
    const session = (body.reset ? null : await sessions.get(key)) ?? newSession();
    const reply = await agent.respond(session, [{ text, at: now() }], phone);
    if (session.offer) session.offer.sentAt = now() - 1;
    await sessions.set(key, session);
    return { reply, flow: session.flow, offer: session.offer && { action: session.offer.action, args: session.offer.args } };
  };
}
