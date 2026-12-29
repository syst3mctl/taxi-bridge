import { test } from "node:test";
import assert from "node:assert/strict";
import { createHandlers } from "../src/handlers.js";
import { createApp } from "../src/app.js";
import { twilioSignature } from "../src/sms/twilio.js";
import { createLlm } from "../src/sms/llm.js";
import { createAgent } from "../src/sms/agent.js";
import { createInbox, createSimulator } from "../src/sms/inbox.js";
import { smsText, isPlainYes, blocksConfirm } from "../src/sms/text.js";

const PHONE = "+18455550142";
const OURS = "+18455550100";
const quiet = { info() {}, error() {} };

// Firebase that really keeps the trips, so a booking shows up afterwards.
function fakeFirebase() {
  const calls = [];
  const trips = {};
  let fail = null;
  return {
    calls,
    trips,
    failNext(name) { fail = name; },
    async callFunction(name, data) {
      if (fail === name) { fail = null; throw new Error("boom"); }
      calls.push({ name, data });
      if (name === "getCalculatedRoute") return { success: true, data: { total_distance_miles: 5, total_duration_minutes: 14, fare_amount: 23.5, toll_amount: 0, has_tolls: false } };
      if (name === "adminCreateTrip") {
        const tripId = `t${Object.keys(trips).length + 1}`;
        const stop = (s) => ({ address: s.address, location: { latitude: s.lat, longitude: s.lng } });
        trips[tripId] = { status: data.scheduledFor ? "scheduled" : "searching", scheduled_date: data.scheduledFor, client_phone_e164: data.clientPhoneNumber, stop_progress: { destinations: [data.pickup, ...data.drops].map(stop) }, fare_amount: data.fareAmount, created_at: Date.now(), notes: data.notes };
        return { tripId, status: trips[tripId].status };
      }
      if (name === "adminCancelTrip") { delete trips[data.tripId]; return {}; }
      if (name === "adminEditTrip") {
        if (data.edits.destinations) trips[data.tripId].stop_progress.destinations = data.edits.destinations;
        return { updatedFields: Object.keys(data.edits), status: trips[data.tripId].status };
      }
      throw new Error(name);
    },
    count: (name) => calls.filter((c) => c.name === name).length,
    async readTrip(id) { return trips[id] ? { live: true, trip: trips[id] } : null; },
    async findLiveTripsByPhone(p) { return Object.entries(trips).filter(([, t]) => t.client_phone_e164 === p).map(([tripId, trip]) => ({ tripId, trip })); },
  };
}

const geocode = async (text) => /nowhere/.test(text) ? null : { address: `${text}, NY, USA`, lat: 41, lng: -74, placeId: "p", precise: true };

// Scripted model. Router calls (no tools key) take from `flows`, the rest from `turns`.
function fakeChat() {
  const chat = async (req) => {
    chat.seen.push(req);
    const q = req.tools === undefined ? chat.flows : chat.turns;
    const next = q.shift();
    if (next === undefined) throw new Error("model script is empty");
    if (next instanceof Error) throw next;
    if (typeof next === "string") return { text: next, toolCalls: [] };
    const [name, args] = next;
    return { text: "", toolCalls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args ?? {}) } }] };
  };
  Object.assign(chat, { seen: [], flows: [], turns: [] });
  return chat;
}

function memory() {
  const m = new Map();
  return { m, async get(k) { return m.has(k) ? JSON.parse(m.get(k)) : null; }, async set(k, v) { m.set(k, JSON.stringify(v)); }, async deleteOlderThan(ms) { let n = 0; for (const [k, v] of m) if (JSON.parse(v).updatedAt < ms) { m.delete(k); n++; } return n; } };
}

function setup() {
  const fb = fakeFirebase();
  const chat = fakeChat();
  const sessions = memory();
  let clock = Date.now();
  const now = () => (clock += 5);
  const handlers = createHandlers({ firebase: fb, geocode });
  const agent = createAgent({ handlers, chat, timeZone: "America/New_York", brand: "My Driver", helpPhone: "(845) 843-5555", now, log: quiet });
  const simulate = createSimulator({ agent, sessions, now });
  const say = async (text) => (await simulate({ from: PHONE, text })).reply;
  return { fb, chat, sessions, agent, handlers, say, simulate, advance: (ms) => { clock += ms; }, now };
}

const BOOK = ["prepare_booking", { pickup_address: "5 Main St, Monroe", dropoff_address: "JFK" }];

test("books only after the customer agrees to the offer", async () => {
  const s = setup();
  s.chat.flows.push("book");
  s.chat.turns.push(BOOK);
  const offer = await s.say("taxi from 5 Main St Monroe to JFK");
  assert.match(offer, /Pickup: 5 Main St, Monroe, NY\nDrop-off: JFK, NY\nTime: now\nPrice: \$23\.50.*\nReply OK to book it\./);
  assert.equal(s.fb.count("adminCreateTrip"), 0);

  const done = await s.say("Yes!");
  assert.match(done, /^Booked\. We are looking for a driver now/);
  assert.equal(s.fb.count("adminCreateTrip"), 1);
  assert.equal(s.fb.trips.t1.client_phone_e164, PHONE);
  assert.match(s.fb.trips.t1.notes, /AI text agent/);
});

test("the model cannot confirm in the turn that makes the offer", async () => {
  const s = setup();
  s.chat.flows.push("book");
  s.chat.turns.push(["confirm"], BOOK);
  await s.say("taxi now 5 Main St Monroe to JFK, yes book it");
  assert.equal(s.fb.count("adminCreateTrip"), 0);
});

test("'yes but ...' is not a yes", async () => {
  const s = setup();
  s.chat.flows.push("book", "book");
  s.chat.turns.push(BOOK, ["confirm"], ["prepare_booking", { ...BOOK[1], dropoff_address: "LaGuardia" }]);
  await s.say("taxi 5 Main St Monroe to JFK");
  const r = await s.say("yes but to LaGuardia instead");
  assert.equal(s.fb.count("adminCreateTrip"), 0);
  assert.match(r, /Drop-off: LaGuardia/);
});

test("an offer that was not taken up is gone for a later yes", async () => {
  const s = setup();
  s.chat.flows.push("book", "other", "other");
  s.chat.turns.push(BOOK, "No problem. Anything else?", "Do you want to book, change, cancel or check a ride?");
  await s.say("taxi 5 Main St Monroe to JFK");
  await s.say("no, leave it");
  await s.say("yes");
  assert.equal(s.fb.count("adminCreateTrip"), 0);
});

test("an offer expires", async () => {
  const s = setup();
  s.chat.flows.push("book", "book");
  s.chat.turns.push(BOOK, BOOK);
  await s.say("taxi 5 Main St Monroe to JFK");
  s.advance(31 * 60 * 1000);
  assert.match(await s.say("yes"), /Reply OK to book/);
  assert.equal(s.fb.count("adminCreateTrip"), 0);
});

test("a failed booking can be retried without a second trip", async () => {
  const s = setup();
  s.chat.flows.push("book");
  s.chat.turns.push(BOOK);
  await s.say("taxi 5 Main St Monroe to JFK");
  s.fb.failNext("adminCreateTrip");
  assert.match(await s.say("ok"), /could not confirm/);
  assert.match(await s.say("ok"), /^Booked/);
  assert.equal(s.fb.count("adminCreateTrip"), 1);
});

test("cancel and change work on the customer's own ride", async () => {
  const s = setup();
  s.chat.flows.push("book", "change");
  s.chat.turns.push(BOOK, ["prepare_change", { new_dropoff_address: "LaGuardia" }], ["prepare_cancel"]);
  await s.say("taxi 5 Main St Monroe to JFK");
  await s.say("ok");
  assert.match(await s.say("take me to LaGuardia"), /Drop-off: LaGuardia, NY\nNew price: about \$23\.50\nReply OK to change it/);
  assert.equal(s.fb.count("adminEditTrip"), 0);
  assert.match(await s.say("ok"), /updated/);
  // "cancel my ride" needs no router call
  assert.match(await s.say("please cancel my ride"), /^Cancel your ride from 5 Main St, Monroe, NY\?\nReply OK to cancel it\.$/);
  assert.equal(s.fb.count("adminCancelTrip"), 0);
  assert.equal(await s.say("yes cancel it"), "Your ride is canceled.");
  assert.equal(s.fb.count("adminCancelTrip"), 1);
});

test("a claim of a booking that did not happen is not sent", async () => {
  const s = setup();
  s.chat.flows.push("book");
  s.chat.turns.push("Great, your ride is booked!", "What is the drop-off address?");
  assert.equal(await s.say("taxi from 5 Main St Monroe"), "What is the drop-off address?");
});

test("an offer the model writes itself is never sent; the real one is, and OK works", async () => {
  const fake = "Your ride after the change:\nTime: Wednesday, January 2 at 11:30 AM\nReply OK to change it.";
  const s = setup();
  s.fb.trips.t1 = { status: "scheduled", scheduled_date: "2030-01-02T15:00:00.000Z", client_phone_e164: PHONE, pickup: { address: "A", lat: 1, lng: 1 }, drops: [] };
  s.chat.flows.push("change", "change");
  // first turn: the model copies an offer, is corrected, then calls the tool
  s.chat.turns.push(fake, ["prepare_change", { new_pickup_time: "2030-01-02T11:30" }]);
  const r = await s.simulate({ from: PHONE, text: "change my pickup time to 11:30 AM" });
  assert.match(r.reply, /11:30 AM\nReply OK to change it\.$/);
  assert.equal(r.offer.action, "change");
  assert.equal(await s.say("OK"), "Your ride is updated.");
  assert.equal(s.fb.count("adminEditTrip"), 1);

  // the model insists: the customer is told that nothing changed
  s.chat.turns.push(fake, fake);
  const stuck = await s.simulate({ from: PHONE, text: "change my pickup time to noon" });
  assert.match(stuck.reply, /Your ride is not changed\..*\(845\) 843-5555/);
  assert.equal(stuck.offer, null);
});

for (const [flow, text] of [["book", "Taxi to JFK, $50. Shall I book it?"], ["cancel", "Do you want me to cancel it?"], ["cancel", 'Reply with "yes" to cancel.'], ["other", "Reply OK to book it."]]) {
  test(`no model-written offer in ${flow}: ${text}`, async () => {
    const s = setup();
    s.chat.flows.push(flow);
    s.chat.turns.push(text, text);
    assert.match(await s.say("hm"), /^Sorry, I did not get that\./);
  });
}

test("the model sees earlier offers as tool calls, not as text to copy", async () => {
  const s = setup();
  s.chat.flows.push("book", "book", "other");
  s.chat.turns.push(BOOK, "Which city?", "Hello.");
  await s.say("taxi 5 Main St Monroe to JFK");
  await s.say("make it to the mall");
  const sent = s.chat.seen.at(-1).messages;
  assert.equal(sent[2].tool_calls[0].function.name, "prepare_booking");
  assert.deepEqual(JSON.parse(sent[2].tool_calls[0].function.arguments), BOOK[1]);
  assert.equal(sent[3].tool_call_id, sent[2].tool_calls[0].id);
  await s.say("hello"); // no tools in this flow: the offer is left out
  assert.ok(s.chat.seen.at(-1).messages.every((m) => m.role !== "tool" && !(m.role === "assistant" && /Reply OK/.test(m.content))));
});

test("a name or note copied from the whole text is dropped, a real one is kept", async () => {
  const text = "I need a taxi from 5 Main St, Monroe to JFK, my name is Dana Levi, I have two suitcases";
  const run = async (extra) => {
    const s = setup();
    s.chat.flows.push("book");
    s.chat.turns.push(["prepare_booking", { ...BOOK[1], ...extra }]);
    await s.say(text);
    await s.say("ok");
    return s.fb.trips.t1.notes;
  };
  assert.equal(await run({ customer_name: text, notes: text }), "Booked by AI text agent.");
  assert.equal(await run({ customer_name: "John Smith" }), "Booked by AI text agent.");
  assert.equal(await run({ customer_name: "Dana Levi", notes: "two suitcases" }), "Booked by AI text agent. Name: Dana Levi. two suitcases");
});

test("an unknown address goes back to the model", async () => {
  const s = setup();
  s.chat.flows.push("book");
  s.chat.turns.push(["prepare_booking", { pickup_address: "nowhere", dropoff_address: "JFK" }], "Please text the pickup street and city.");
  assert.equal(await s.say("taxi from nowhere to JFK"), "Please text the pickup street and city.");
  assert.match(s.chat.seen.at(-1).messages.at(-1).content, /could not find/);
});

test("status is written from the real rides; a model failure gives the phone number", async () => {
  const s = setup();
  assert.match(await s.say("status"), /^There is no active ride/);
  const trip = (extra) => ({ client_phone_e164: PHONE, pickup: { address: "5 Main St, Monroe, NY, USA", lat: 1, lng: 1 }, drops: [], ...extra });
  s.fb.trips.t1 = trip({ status: "scheduled", scheduled_date: "2030-01-02T15:00:00.000Z" });
  assert.equal(await s.say("status"), "Your ride from 5 Main St, Monroe, NY: booked for Wednesday, January 2 at 10:00 AM. No driver is assigned yet.\nQuestions? Call (845) 843-5555.");
  s.fb.trips.t1 = trip({ status: "en_route_to_pickup", driver_id: "d" });
  assert.match(await s.say("Status?"), /: on the way: the driver is heading to the pickup\./);
  assert.equal(s.chat.seen.length, 0);
  s.chat.flows.push(new Error("down"));
  assert.match(await s.say("hello"), /call \(845\) 843-5555/);
});

test("text helpers", () => {
  assert.equal(smsText("It\u2019s **caf\u00e9** \u2013 ok \u{1F600}"), "It's cafe - ok");
  assert.ok(smsText("word ".repeat(300)).length <= 480);
  for (const y of ["Yes", "ok.", "Yes, please", "OK book it"]) assert.ok(isPlainYes(y), y);
  for (const n of ["yes cancel it", "yes at 5", "no", "not ok", "yes?"]) assert.ok(!isPlainYes(n, "book"), n);
  assert.ok(isPlainYes("Yes, cancel it", "cancel"));
  assert.ok(blocksConfirm("yes don't") && blocksConfirm("yes cancel that", "book") && !blocksConfirm("yes that works for me", "book"));
});

test("reasoning is cut from the model's text", async () => {
  const chat = createLlm({ aiBaseUrl: "https://ai/v1/", aiApiKey: "k", aiModel: "m" }, { fetchImpl: async (url) => {
    assert.equal(url, "https://ai/v1/chat/completions");
    return new Response(JSON.stringify({ choices: [{ message: { content: "<think>hm</think>\nbook" } }] }));
  } });
  assert.equal((await chat({ messages: [] })).text, "book");
});

// --- webhook and queue ---

function inboxSetup(respond) {
  const sent = [];
  const turns = [];
  const sessions = memory();
  const agent = { async respond(session, batch, phone) { turns.push(batch.map((b) => b.text)); session.history.push({}); session.updatedAt = Date.now(); return respond ? respond(session, batch, phone) : "hi"; } };
  const inbox = createInbox({ agent, sessions, send: async (m) => { sent.push(m); return true; }, helpPhone: "H", brand: "My Driver", quietMs: 15, log: quiet });
  let n = 0;
  const text = (Body, extra) => inbox.receive({ From: PHONE, To: OURS, Body, MessageSid: `SM${n++}`, ...extra });
  return { sent, turns, sessions, inbox, text };
}

test("texts sent together get one answer; the first answer names us", async () => {
  const s = inboxSetup();
  s.text("5 Main St");
  s.text("Monroe");
  await s.inbox.idle();
  s.text("hello");
  await s.inbox.idle();
  assert.deepEqual(s.turns, [["5 Main St", "Monroe"], ["hello"]]);
  assert.deepEqual(s.sent.map((m) => m.body), ["My Driver: hi\nReply STOP to opt out.", "hi"]);
  assert.deepEqual([s.sent[0].from, s.sent[0].to], [OURS, PHONE]);
});

test("STOP, HELP, foreign numbers and repeats are not answered; yes is", async () => {
  const s = inboxSetup();
  assert.equal(s.text("CANCEL", { OptOutType: "STOP" }), "handled_by_twilio");
  assert.equal(s.text("HELP", { OptOutType: "HELP" }), "handled_by_twilio");
  assert.equal(s.text("START", { OptOutType: "START" }), "handled_by_twilio");
  assert.equal(s.text("hi", { From: "+995555123456" }), "not_allowed");
  assert.equal(s.text("Yes", { OptOutType: "START", MessageSid: "X" }), "queued");
  assert.equal(s.text("Yes", { MessageSid: "X" }), "duplicate");
  await s.inbox.idle();
  assert.equal(s.sent.length, 1);
});

test("too many texts get one notice, then silence", async () => {
  const s = inboxSetup();
  const out = Array.from({ length: 43 }, () => s.text("hi"));
  assert.deepEqual(out.slice(-3), ["over_limit", "over_limit", "over_limit"]);
  await s.inbox.idle();
  assert.equal(s.sent.filter((m) => /too many/.test(m.body)).length, 1);
});

test("a yes typed before the offer was sent does not book", async () => {
  const s = setup();
  s.chat.flows.push("book", "book");
  s.chat.turns.push(BOOK, BOOK);
  const session = (await import("../src/sms/agent.js")).newSession();
  await s.agent.respond(session, [{ text: "taxi", at: s.now() }], PHONE);
  const early = s.now();
  session.offer.sentAt = s.now();
  await s.agent.respond(session, [{ text: "yes", at: early }], PHONE);
  assert.equal(s.fb.count("adminCreateTrip"), 0);
});

test("old conversations are deleted", async () => {
  const s = inboxSetup();
  await s.sessions.set("+1", { updatedAt: Date.now() - 25 * 3600e3 });
  await s.sessions.set("+2", { updatedAt: Date.now() });
  assert.equal(await s.inbox.cleanUp(), 1);
});

test("signature matches Twilio's own library", () => {
  // Value made with twilio-node getExpectedTwilioSignature.
  assert.equal(twilioSignature("12345", "https://taxi-bridge.example.com/sms/twilio", { Body: "Hi & café", From: PHONE, AccountSid: "ACtest", To: OURS }), "hW8R8zXGIoE3Ua/csRo2lRVRPYU=");
});

test("webhook takes only signed requests of our account", async () => {
  const got = [];
  const url = "https://taxi-bridge.example.com/sms/twilio";
  const sms = { inbox: { receive: (p) => { got.push(p); return "queued"; } }, twilio: { accountSid: "ACtest", authToken: "12345", webhookUrl: url } };
  const run = async (opts, fn) => {
    const server = createApp({ handlers: {}, bridgeApiKey: "k", log: quiet, ...opts });
    await new Promise((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try { await fn(base); } finally { server.close(); }
  };
  const post = (base, params, sig) => fetch(`${base}/sms/twilio`, { method: "POST", headers: { "X-Twilio-Signature": sig }, body: new URLSearchParams(params) });
  await run({ sms }, async (base) => {
    const p = { AccountSid: "ACtest", Body: "Hi & café + more", From: PHONE };
    const good = await post(base, p, twilioSignature("12345", url, p));
    assert.equal(good.status, 200);
    assert.equal(await good.text(), "<Response/>");
    assert.equal(got[0].Body, "Hi & café + more");
    assert.equal((await post(base, { ...p, Body: "x" }, twilioSignature("12345", url, p))).status, 403);
    const other = { ...p, AccountSid: "ACother" };
    assert.equal((await post(base, other, twilioSignature("12345", url, other))).status, 403);
    assert.equal((await fetch(`${base}/sms/simulate`, { method: "POST" })).status, 404);
  });
  await run({}, async (base) => assert.equal((await post(base, {}, "x")).status, 404));
  await run({ sms: { simulate: async () => ({ reply: "x" }) } }, async (base) => {
    assert.equal((await fetch(`${base}/sms/simulate`, { method: "POST", body: "{}" })).status, 401);
  });
});
