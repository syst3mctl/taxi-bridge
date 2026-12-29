// The text conversation: one call to respond() per customer turn.
//
// Nothing is booked, changed or canceled in the turn that asks for it. A
// prepare_* tool runs the bridge's own checks (dry_run) and stores the exact
// request as an offer; only a "yes" to that offer, sent after the customer got
// it, carries the stored request out. So the model can misread a message, but
// it cannot book something the customer did not see.

import { randomUUID } from "node:crypto";
import { ToolError } from "../handlers.js";
import { speakTime } from "../time.js";
import { FLOWS, systemPrompt, routerPrompt, toolsFor } from "./prompts.js";
import { smsText, isPlainYes, blocksConfirm } from "./text.js";

const HISTORY = 12;
const OFFER_TTL_MS = 30 * 60 * 1000;
const MAX_MODEL_CALLS = 4;

const PREPARE = {
  prepare_booking: { action: "book", handler: "createTrip", fields: ["pickup_address", "dropoff_address", "pickup_time", "customer_name", "notes"] },
  prepare_change: { action: "change", handler: "changeTrip", fields: ["trip_id", "new_pickup_address", "new_dropoff_address", "new_pickup_time"] },
  prepare_cancel: { action: "cancel", handler: "cancelTrip", fields: ["trip_id"] },
};
const FALLBACK = {
  book: "Nothing is booked yet. Please text the pickup and drop-off address with the city.",
  change: 'Your ride is not changed. Please text what to change, for example "change my pickup time to 5 PM".',
  cancel: 'Your ride is not canceled. To cancel it, please text "cancel my ride".',
  other: "Do you want to book, change, cancel or check a ride?",
};
const HANDLER = { book: "createTrip", change: "changeTrip", cancel: "cancelTrip" };

// The model claiming a result that only code may announce.
const CLAIM = {
  book: /\b(booked|confirmed|scheduled)\b|on (its|the) way/i,
  change: /\b(changed|updated|moved)\b/i,
  cancel: /\bcancell?ed\b/i,
};
// The model writing an offer itself. Nothing is stored behind it, so the
// customer's "OK" would do nothing.
const OFFER = /\breply\s+(with\s+)?["']?(ok|okay|yes|y)\b|\b(shall|should) (i|we) (book|change|update|cancel)\b|\b(want|like) (me|us) to (book|change|update|cancel)\b|\bconfirm\b[^.?!]*\b(booking|ride|change|cancell?ation)\b/i;
const NEGATED = /\b(not|nothing|no|yet|never|once|if|want|would)\b|n't/i;

// The model sometimes fills an optional field with the customer's whole text.
// Neither field is worth a wrong note on the trip, so a doubtful one is dropped.
function dropCopiedText(args, history) {
  const norm = (v) => v.toLowerCase().replace(/\s+/g, " ").trim();
  const said = history.filter((m) => m.role === "user").map((m) => norm(m.content));
  const name = args.customer_name && norm(args.customer_name);
  if (name && (/\d/.test(name) || name.split(" ").length > 4 || said.includes(name) && name.split(" ").length > 2 || !said.some((t) => t.includes(name)))) delete args.customer_name;
  const notes = args.notes && norm(args.notes);
  if (notes && [args.pickup_address, args.dropoff_address].some((a) => a && notes.includes(norm(a)))) delete args.notes;
}

// What the model sees of the conversation. An offer is shown as the tool call
// that made it: shown as text, the model copies the text next time instead of
// calling the tool.
function forModel(history, withTools) {
  return history.flatMap((m, i) => {
    if (m.role === "user" || !OFFER.test(m.content)) return [{ role: m.role, content: m.content }];
    if (!m.offer || !withTools) return [];
    const id = `offer_${i}`;
    const name = Object.keys(PREPARE).find((k) => PREPARE[k].action === m.offer.action);
    return [
      { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(m.offer.args) } }] },
      { role: "tool", tool_call_id: id, content: JSON.stringify({ ok: true, sent_to_customer: m.content }) },
    ];
  });
}

const shortAddress = (a) => String(a ?? "").replace(/, USA$/, "");
const money = (n) => `$${Number(n).toFixed(2)}`;

export const newSession = () => ({ history: [], flow: null, offer: null, updatedAt: 0, sids: [] });

export function createAgent({ handlers, chat, timeZone, brand, helpPhone, now = Date.now, log = console }) {
  const sorry = `Sorry, something went wrong on our side. Please try again in a minute or call ${helpPhone}.`;

  function offerText(action, p) {
    const lines = [];
    if (action === "book") {
      lines.push(`Pickup: ${shortAddress(p.pickup_address)}`);
      lines.push(p.dropoff_address ? `Drop-off: ${shortAddress(p.dropoff_address)}` : "Drop-off: not set");
      lines.push(`Time: ${p.pickup_time_local ?? "now"}`);
      lines.push(p.fare_amount !== null ? `Price: ${money(p.fare_amount)}${p.has_tolls ? " plus tolls" : ""}, about ${p.duration_minutes} min` : "Price: set when we know the drop-off");
      lines.push("Reply OK to book it.");
    } else if (action === "change") {
      lines.push("Your ride after the change:");
      if (p.changes_route) lines.push(`Pickup: ${shortAddress(p.pickup_address)}`, `Drop-off: ${shortAddress(p.dropoff_address)}`);
      if (p.pickup_time_local) lines.push(`Time: ${p.pickup_time_local}`);
      if (p.changes_route) lines.push(p.fare_amount !== null ? `New price: about ${money(p.fare_amount)}` : "The price will be recalculated.");
      lines.push("Reply OK to change it.");
    } else {
      lines.push(`Cancel your ride from ${shortAddress(p.pickup_address)}${p.pickup_time_local ? `, ${p.pickup_time_local}` : ""}?`);
      lines.push("Reply OK to cancel it.");
    }
    return lines.join("\n");
  }

  function resultText(action, r) {
    if (action === "book") {
      if (r.already_booked) return "This ride is already booked, so we did not book a second one.";
      const next = r.pickup_time_local
        ? `Booked for ${r.pickup_time_local}. A dispatcher will assign a driver.`
        : "Booked. We are looking for a driver now.";
      return `${next} Text "status" to check on it, or "cancel my ride" to cancel.`;
    }
    if (action === "change") return `Your ride is updated.${r.fare_amount !== null && r.updated_fields?.length ? ` Price: ${money(r.fare_amount)}.` : ""}`;
    return "Your ride is canceled.";
  }

  async function listRides(phone) {
    try {
      const r = await handlers.tripStatus({ customer_phone: phone });
      return r.trips ?? [r];
    } catch (err) {
      if (err instanceof ToolError && err.code === "no_active_trip") return [];
      throw err;
    }
  }

  // Written by code: the model added "shortly" to a ride booked for tomorrow.
  function statusText(rides) {
    if (!rides.length) return "There is no active ride under this phone number. To book one, text us the pickup and drop-off address.";
    const lines = rides.slice(0, 3).map((t) => {
      const what = t.status === "scheduled" && t.pickup_time_local
        ? `booked for ${t.pickup_time_local}. ${t.has_driver ? "A driver is assigned." : "No driver is assigned yet."}`
        : t.message.replace(/^The trip is /, "");
      return `Your ride from ${shortAddress(t.pickup_address)}: ${what}`;
    });
    if (rides.length > 3) lines.push(`And ${rides.length - 3} more.`);
    return [...lines, `Questions? Call ${helpPhone}.`].join("\n");
  }

  const rideLines = (rides) => rides.length
    ? rides.map((t) => `- trip_id ${t.trip_id}: from ${shortAddress(t.pickup_address)}${t.dropoff_address ? ` to ${shortAddress(t.dropoff_address)}` : ""}. ${t.message}`).join("\n")
    : "none";

  async function pickFlow(session, text, messages) {
    if (/\bcancel\b[^.?!]*\b(ride|trip|taxi|cab|car|booking|order)\b/i.test(text)) return "cancel";
    if (/^\s*status\s*[.?!]*\s*$/i.test(text)) return "status";
    const { text: answer } = await chat({ messages: [{ role: "system", content: routerPrompt(session.flow) }, ...messages.slice(-5)], maxTokens: 200 });
    const word = answer.toLowerCase().match(/[a-z]+/g)?.find((w) => FLOWS.includes(w));
    return word ?? session.flow ?? "other";
  }

  // Runs the stored offer. A failure we cannot explain keeps the offer: the
  // same call_id makes a second "yes" safe even if the first one went through.
  async function carryOut(session, phone, at) {
    const offer = session.offer;
    try {
      const r = await handlers[HANDLER[offer.action]]({ ...offer.args, customer_phone: phone, channel: "sms", call_id: offer.id });
      session.offer = null;
      session.flow = null;
      return { reply: resultText(offer.action, r) };
    } catch (err) {
      if (err instanceof ToolError && err.status < 500) {
        session.offer = null;
        return { problem: err.message };
      }
      log.error?.(`[sms] ${offer.action} failed: ${err.message}`);
      offer.at = at;
      return { reply: `Sorry, something went wrong and we could not confirm that. Reply OK to try again, or call ${helpPhone}.` };
    }
  }

  // batch: [{ text, at }] - texts that arrived together count as one turn.
  // Changes `session` and returns the reply.
  async function respond(session, batch, phone) {
    const t = now();
    const text = batch.map((m) => m.text).join("\n");
    const offer = session.offer && t - session.offer.at < OFFER_TTL_MS ? session.offer : null;
    session.offer = offer;
    // A "yes" typed before the offer arrived was an answer to something else.
    const seen = !!offer && !!offer.sentAt && batch.every((m) => m.at > offer.sentAt);

    session.history.push({ role: "user", content: text });
    session.history = session.history.slice(-HISTORY);
    const finish = (reply) => {
      const out = smsText(reply);
      const made = session.offer;
      session.history.push({ role: "assistant", content: out, ...(made && { offer: { action: made.action, args: made.args } }) });
      session.updatedAt = t;
      return out;
    };

    try {
      let problem = null;
      if (seen && batch.every((m) => isPlainYes(m.text, offer.action))) {
        const r = await carryOut(session, phone, t);
        if (r.reply) return finish(r.reply);
        problem = r.problem;
        session.flow = offer.action;
      } else {
        session.flow = await pickFlow(session, text, session.history);
      }
      return finish(await converse(session, { text, phone, t, seen, offer, problem }));
    } catch (err) {
      log.error?.(`[sms] turn failed: ${err.message}`);
      session.offer = null;
      return finish(sorry);
    }
  }

  async function converse(session, { text, phone, t, seen, offer, problem }) {
    const flow = session.flow;
    const canConfirm = seen && !problem && offer.action === flow && !blocksConfirm(text, flow);
    // An offer lives for one answer. If this turn does not confirm or renew
    // it, a later "yes" must not carry it out.
    session.offer = null;

    const rides = await listRides(phone);
    if (flow === "status") return statusText(rides);
    const tools = toolsFor(flow, canConfirm);
    const messages = [
      {
        role: "system",
        content: systemPrompt({
          flow, brand, helpPhone, phone,
          now: `${speakTime(t, timeZone)}, ${new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric" }).format(t)}`,
          rides: rideLines(rides),
          offer: offer?.text,
        }),
      },
      ...forModel(session.history, tools.length > 0),
    ];
    if (problem) messages.push({ role: "user", content: `[system note, not from the customer] The customer agreed, but it was not done: ${problem} Explain this in simple words and ask for what is needed.` });

    let corrected = false;
    let alreadyBooked = false;
    for (let i = 0; i < MAX_MODEL_CALLS; i++) {
      const out = await chat({ messages, tools });
      const call = out.toolCalls[0];
      if (!call) {
        const claims = !alreadyBooked && CLAIM[flow] && out.text.split(/(?<=[.!?])\s+/).some((x) => CLAIM[flow].test(x) && !NEGATED.test(x));
        if (out.text && !claims && !OFFER.test(out.text)) return out.text;
        if (corrected) break;
        corrected = true;
        messages.push({ role: "user", content: "[system note, not from the customer] That text was not sent. Nothing has been booked, changed or canceled, and only your tool can show the customer an offer. Call the tool now if you have the details, or ask the customer for what is missing." });
        continue;
      }

      const name = call.function?.name;
      let result;
      if (name === "confirm" && canConfirm) {
        session.offer = offer;
        const r = await carryOut(session, phone, t);
        if (r.reply) return r.reply;
        result = { ok: false, message: r.problem };
      } else if (PREPARE[name]?.action === flow) {
        const p = await prepare(PREPARE[name], call, phone, session.history);
        if (p.offer) {
          session.offer = { ...p.offer, at: t };
          return p.offer.text;
        }
        alreadyBooked ||= !!p.result.already_booked;
        result = p.result;
      } else {
        result = { ok: false, message: "That tool is not available now." };
      }
      messages.push({ role: "assistant", content: out.text || null, tool_calls: [call] });
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
    }
    return `Sorry, I did not get that. ${FALLBACK[flow]} Or call ${helpPhone}.`;
  }

  async function prepare({ action, handler, fields }, call, phone, history) {
    let given;
    try {
      given = JSON.parse(call.function.arguments || "{}") ?? {};
    } catch {
      return { result: { ok: false, message: "The arguments were not valid JSON. Try again." } };
    }
    const args = {};
    for (const f of fields) if (typeof given[f] === "string" && given[f].trim()) args[f] = given[f].trim();
    dropCopiedText(args, history);
    try {
      const p = await handlers[handler]({ ...args, customer_phone: phone, channel: "sms", dry_run: true });
      if (!p.dry_run) return { result: { ok: true, ...p } }; // several rides, or already booked
      if (p.trip_id) args.trip_id = p.trip_id; // the "yes" is about this ride only
      return { offer: { id: randomUUID(), action, args, text: offerText(action, p) } };
    } catch (err) {
      if (err instanceof ToolError && err.status < 500) return { result: { ok: false, message: err.message } };
      throw err;
    }
  }

  return { respond };
}
