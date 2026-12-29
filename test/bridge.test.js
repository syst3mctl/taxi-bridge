import { test } from "node:test";
import assert from "node:assert/strict";
import { createHandlers } from "../src/handlers.js";
import { createApp } from "../src/app.js";
import { normalizePhoneE164 } from "../src/phone.js";
import { parseLocalTime, speakTime } from "../src/time.js";

const KEY = "test-key";

function fakeFirebase() {
  const calls = [];
  const trips = {
    t1: { status: "searching", client_phone_e164: "+12125550100", pickup: { address: "A", lat: 40.1, lng: -73.1 }, drops: [{ address: "B", lat: 40.2, lng: -73.2 }], fare_amount: 30.123 },
    t2: { status: "in_progress", client_phone_e164: "+12125550100", pickup: { address: "A" }, drops: [] },
  };
  return {
    calls,
    trips,
    async callFunction(name, data) {
      calls.push({ name, data });
      if (name === "getCalculatedRoute") {
        return { success: true, data: { total_distance_miles: 5.2, total_duration_minutes: 14.4, fare_amount: 23.5, toll_amount: 0, has_tolls: false, is_fixed_price: false, google_maps_url: "https://maps" } };
      }
      if (name === "adminCreateTrip") return { tripId: "new1", status: data.scheduledFor ? "scheduled" : "searching", createdAt: 1 };
      if (name === "adminCancelTrip") return { success: true };
      if (name === "adminEditTrip") return { tripId: data.tripId, updatedFields: Object.keys(data.edits), status: trips[data.tripId].status };
      throw new Error("unexpected " + name);
    },
    async readTrip(id) {
      return trips[id] ? { live: true, trip: trips[id] } : null;
    },
    async findLiveTripsByPhone(phone) {
      return Object.entries(trips).filter(([, t]) => t.client_phone_e164 === phone).map(([tripId, trip]) => ({ tripId, trip }));
    },
  };
}

const geocode = async (text) => {
  if (text === "nowhere") return null;
  if (text === "Brooklyn") return { address: "Brooklyn, NY, USA", lat: 1, lng: 1, placeId: "p0", precise: false };
  return { address: `${text}, New York, NY`, lat: 40.7, lng: -74, placeId: "p1", precise: true };
};

async function withServer(fb, fn) {
  const server = createApp({ handlers: createHandlers({ firebase: fb, geocode }), bridgeApiKey: KEY, log: {} });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body, key = KEY) => {
    const res = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", "X-Bridge-Key": key }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  try {
    await fn(post);
  } finally {
    server.close();
  }
}

test("phone normalisation matches the server rule", () => {
  assert.equal(normalizePhoneE164("(212) 555-0100"), "+12125550100");
  assert.equal(normalizePhoneE164("1 212 555 0100"), "+12125550100");
  assert.equal(normalizePhoneE164("+995 555 12 34 56"), "+995555123456");
  assert.equal(normalizePhoneE164("12345"), null);
});

test("rejects a wrong key", async () => {
  await withServer(fakeFirebase(), async (post) => {
    const r = await post("/tools/quote", {}, "nope");
    assert.equal(r.status, 401);
  });
});

test("quote returns price and route", async () => {
  await withServer(fakeFirebase(), async (post) => {
    const r = await post("/tools/quote", { pickup_address: "5th Ave", dropoff_address: "JFK" });
    assert.equal(r.status, 200);
    assert.equal(r.body.fare_amount, 23.5);
    assert.match(r.body.message, /\$23\.50/);
  });
});

test("imprecise or unknown address asks the caller again", async () => {
  await withServer(fakeFirebase(), async (post) => {
    let r = await post("/tools/quote", { pickup_address: "Brooklyn", dropoff_address: "JFK" });
    assert.equal(r.body.status, 422);
    assert.equal(r.body.error, "address_not_precise");
    r = await post("/tools/quote", { pickup_address: "nowhere", dropoff_address: "JFK" });
    assert.equal(r.body.error, "address_not_found");
  });
});

test("create-trip calls adminCreateTrip with no driver", async () => {
  const fb = fakeFirebase();
  await withServer(fb, async (post) => {
    const r = await post("/tools/create-trip", { customer_phone: "212-555-0199", pickup_address: "5th Ave", dropoff_address: "JFK", customer_name: "Ann", call_id: "c1" });
    assert.equal(r.status, 200);
    assert.equal(r.body.trip_id, "new1");
    const c = fb.calls.find((x) => x.name === "adminCreateTrip").data;
    assert.equal(c.driverId, undefined);
    assert.equal(c.clientPhoneNumber, "+12125550199");
    assert.equal(c.fareAmount, 23.5);
    assert.equal(c.distance_mile, "5.20");
    assert.equal(c.duration_minutes, "14");
    assert.equal(c.drops[0].stopOrder, 1);
    assert.match(c.notes, /AI phone agent.*Ann/);
    assert.match(c.requestId, /^aic-/);
  });
});

test("same call retried gives the same requestId", async () => {
  const fb = fakeFirebase();
  await withServer(fb, async (post) => {
    const body = { customer_phone: "2125550199", pickup_address: "5th Ave", call_id: "c9" };
    await post("/tools/create-trip", body);
    await post("/tools/create-trip", body);
    const ids = fb.calls.filter((x) => x.name === "adminCreateTrip").map((x) => x.data.requestId);
    assert.equal(ids[0], ids[1]);
  });
});

test("pickup-only trip skips pricing", async () => {
  const fb = fakeFirebase();
  await withServer(fb, async (post) => {
    const r = await post("/tools/create-trip", { customer_phone: "2125550199", pickup_address: "5th Ave" });
    assert.equal(r.status, 200);
    assert.equal(fb.calls.some((x) => x.name === "getCalculatedRoute"), false);
    const c = fb.calls.find((x) => x.name === "adminCreateTrip").data;
    assert.deepEqual(c.drops, []);
  });
});

test("past pickup time is refused", async () => {
  await withServer(fakeFirebase(), async (post) => {
    const r = await post("/tools/create-trip", { customer_phone: "2125550199", pickup_address: "5th Ave", pickup_time: "2020-01-01T10:00:00Z" });
    assert.equal(r.body.error, "time_in_past");
  });
});

test("status by trip id needs the same phone", async () => {
  await withServer(fakeFirebase(), async (post) => {
    let r = await post("/tools/trip-status", { trip_id: "t1", customer_phone: "2125550100" });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, "searching");
    r = await post("/tools/trip-status", { trip_id: "t1", customer_phone: "2125550111" });
    assert.equal(r.body.status, 403);
  });
});

test("cancel works before pickup, refused once riding", async () => {
  const fb = fakeFirebase();
  await withServer(fb, async (post) => {
    let r = await post("/tools/cancel-trip", { trip_id: "t1", customer_phone: "2125550100", reason: "changed plans" });
    assert.equal(r.status, 200);
    assert.equal(fb.calls.find((x) => x.name === "adminCancelTrip").data.tripId, "t1");
    r = await post("/tools/cancel-trip", { trip_id: "t2", customer_phone: "2125550100" });
    assert.equal(r.body.status, 409);
  });
});

test("cancel by phone with several active trips asks which one", async () => {
  await withServer(fakeFirebase(), async (post) => {
    const r = await post("/tools/cancel-trip", { customer_phone: "2125550100" });
    assert.equal(r.status, 200);
    assert.equal(r.body.trips.length, 2);
  });
});

test("change-trip moves the drop-off and keeps the pickup", async () => {
  const fb = fakeFirebase();
  await withServer(fb, async (post) => {
    const r = await post("/tools/change-trip", { customer_phone: "212-555-0100", trip_id: "t1", new_dropoff_address: "JFK" });
    assert.equal(r.body.ok, true);
    const edit = fb.calls.find((c) => c.name === "adminEditTrip");
    assert.deepEqual(edit.data.edits.destinations, [
      { address: "A", location: { latitude: 40.1, longitude: -73.1 } },
      { address: "JFK, New York, NY", location: { latitude: 40.7, longitude: -74 } },
    ]);
    assert.equal(edit.data.edits.scheduledDate, undefined);
    assert.equal(r.body.fare_amount, 30.12);
  });
});

test("change-trip refuses wrong phone, riding trips and moving an ASAP ride's time", async () => {
  const fb = fakeFirebase();
  await withServer(fb, async (post) => {
    let r = await post("/tools/change-trip", { customer_phone: "2125550199", trip_id: "t1", new_dropoff_address: "JFK" });
    assert.equal(r.body.error, "not_your_trip");
    r = await post("/tools/change-trip", { customer_phone: "2125550100", trip_id: "t2", new_dropoff_address: "JFK" });
    assert.equal(r.body.error, "not_changeable");
    r = await post("/tools/change-trip", { customer_phone: "2125550100", trip_id: "t1", new_pickup_time: new Date(Date.now() + 3600e3).toISOString() });
    assert.equal(r.body.error, "time_locked");
    r = await post("/tools/change-trip", { customer_phone: "2125550100", trip_id: "t1" });
    assert.equal(r.body.error, "nothing_to_change");
    fb.trips.t1.status = "en_route_to_pickup";
    r = await post("/tools/change-trip", { customer_phone: "2125550100", trip_id: "t1", new_pickup_address: "Times Square" });
    assert.equal(r.body.error, "pickup_locked");
    assert.equal(fb.calls.filter((c) => c.name === "adminEditTrip").length, 0);
  });
});

test("change-trip moves a scheduled ride's time", async () => {
  const fb = fakeFirebase();
  fb.trips.t1.status = "scheduled";
  const when = `${new Date(Date.now() + 7200e3).toISOString().slice(0, 19)}.000Z`; // whole seconds
  const sent = when.replace("Z", "+00:00"); // a bare "Z" would be read as local time
  await withServer(fb, async (post) => {
    const r = await post("/tools/change-trip", { customer_phone: "2125550100", trip_id: "t1", new_pickup_time: sent });
    assert.equal(r.body.ok, true);
    const edit = fb.calls.find((c) => c.name === "adminEditTrip");
    assert.deepEqual(edit.data.edits, { scheduledDate: when });
  });
});

test("change-trip and status read the edited route from stop_progress", async () => {
  const fb = fakeFirebase();
  fb.trips.t1.stop_progress = { revision: 3, destinations: [
    { address: "A", location: { latitude: 40.1, longitude: -73.1 } },
    { address: "C", location: { latitude: 40.3, longitude: -73.3 } },
  ] };
  await withServer(fb, async (post) => {
    let r = await post("/tools/trip-status", { customer_phone: "2125550100", trip_id: "t1" });
    assert.equal(r.body.dropoff_address, "C");
    r = await post("/tools/change-trip", { customer_phone: "2125550100", trip_id: "t1", new_pickup_address: "Times Square" });
    const edit = fb.calls.find((c) => c.name === "adminEditTrip");
    assert.equal(edit.data.expectedStopRevision, 3);
    assert.equal(edit.data.edits.destinations[1].address, "C");
    assert.equal(r.body.pickup_address, "Times Square, New York, NY");
  });
});

const NY = "America/New_York";

test("times without a timezone are New York time, in winter and summer", () => {
  const iso = (t) => parseLocalTime(t, NY)?.toISOString() ?? null;
  assert.equal(iso("2027-01-05T17:00:00"), "2027-01-05T22:00:00.000Z");
  assert.equal(iso("2027-07-05T17:00"), "2027-07-05T21:00:00.000Z");
  assert.equal(iso("2027-01-05T17:00:00Z"), "2027-01-05T22:00:00.000Z");
  assert.equal(iso("2027-01-05T17:00:00-05:00"), "2027-01-05T22:00:00.000Z");
  // Either side of the change on 14 March 2027.
  assert.equal(iso("2027-03-14T01:30"), "2027-03-14T06:30:00.000Z");
  assert.equal(iso("2027-03-14T03:30"), "2027-03-14T07:30:00.000Z");
  assert.equal(iso("2027-02-30T10:00"), null);
  assert.equal(iso("2027-01-05"), null);
  assert.equal(iso("tomorrow"), null);
  assert.equal(speakTime("2027-01-05T22:00:00.000Z", NY), "Tuesday, January 5 at 5:00 PM");
});

// A fake backend that keeps the trips it creates, as the real one does.
function storingFirebase({ delay = 0 } = {}) {
  const fb = fakeFirebase();
  fb.trips = {};
  const call = fb.callFunction;
  fb.callFunction = async (name, data) => {
    const out = await call(name, data);
    if (name !== "adminCreateTrip") return out;
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const tripId = `n${fb.calls.length}`;
    fb.trips[tripId] = {
      status: out.status, client_phone_e164: data.clientPhoneNumber, pickup: data.pickup, drops: data.drops,
      scheduled_date: data.scheduledFor ?? null, created_at: Date.now(), fare_amount: data.fareAmount ?? 0,
    };
    return { ...out, tripId };
  };
  fb.findLiveTripsByPhone = async (phone) =>
    Object.entries(fb.trips).filter(([, t]) => t.client_phone_e164 === phone).map(([tripId, trip]) => ({ tripId, trip }));
  fb.created = () => fb.calls.filter((c) => c.name === "adminCreateTrip");
  return fb;
}

test("a scheduled booking is stored and read back in New York time", async () => {
  const fb = storingFirebase();
  const year = new Date().getUTCFullYear() + 1;
  await withServer(fb, async (post) => {
    const r = await post("/tools/create-trip", { customer_phone: "2125550199", pickup_address: "5th Ave", pickup_time: `${year}-01-05T17:00:00` });
    assert.equal(fb.created()[0].data.scheduledFor, `${year}-01-05T22:00:00.000Z`);
    assert.match(r.body.message, /January 5 at 5:00 PM/);
  });
});

test("a time in the past tells the agent the current date", async () => {
  await withServer(fakeFirebase(), async (post) => {
    const r = await post("/tools/quote", { pickup_address: "5th Ave", dropoff_address: "JFK", pickup_time: "2020-01-01T10:00" });
    assert.equal(r.body.error, "time_in_past");
    assert.ok(r.body.message.includes(`It is now ${speakTime(Date.now(), NY).split(" at ")[0]}`));
  });
});

test("a repeated booking returns the first trip", async () => {
  const fb = storingFirebase();
  const body = { customer_phone: "2125550199", pickup_address: "5th Ave", dropoff_address: "JFK" };
  await withServer(fb, async (post) => {
    const a = await post("/tools/create-trip", body);
    const b = await post("/tools/create-trip", { ...body, notes: "second try" });
    assert.equal(fb.created().length, 1);
    assert.match(a.body.message, /looking for a driver now/);
    assert.equal(b.body.trip_id, a.body.trip_id);
    assert.equal(b.body.already_booked, true);
    const later = { ...body, pickup_time: `${new Date().getUTCFullYear() + 1}-01-05T17:00` };
    const c = await post("/tools/create-trip", later);
    const d = await post("/tools/create-trip", later);
    assert.equal(fb.created().length, 2);
    assert.equal(d.body.trip_id, c.body.trip_id);
  });
});

test("the same booking sent twice at once creates one trip", async () => {
  const fb = storingFirebase({ delay: 50 });
  const body = { customer_phone: "2125550199", pickup_address: "5th Ave", dropoff_address: "JFK" };
  await withServer(fb, async (post) => {
    const [a, b] = await Promise.all([post("/tools/create-trip", body), post("/tools/create-trip", body)]);
    assert.equal(fb.created().length, 1);
    assert.equal(a.body.trip_id, b.body.trip_id);
  });
});

test("a different ride, a canceled one and an old one do not block a new booking", async () => {
  const fb = storingFirebase();
  const body = { customer_phone: "2125550199", pickup_address: "5th Ave", dropoff_address: "JFK" };
  await withServer(fb, async (post) => {
    const { trip_id } = (await post("/tools/create-trip", body)).body;
    await post("/tools/create-trip", { ...body, dropoff_address: "LGA" });
    await post("/tools/create-trip", { ...body, customer_phone: "2125550198" });
    await post("/tools/create-trip", { ...body, pickup_time: `${new Date().getUTCFullYear() + 1}-01-05T17:00` });
    assert.equal(fb.created().length, 4);
    fb.trips[trip_id].status = "canceled";
    const again = await post("/tools/create-trip", body);
    assert.equal(fb.created().length, 5);
    fb.trips[again.body.trip_id].created_at = Date.now() - 11 * 60 * 1000;
    await post("/tools/create-trip", body);
    assert.equal(fb.created().length, 6);
  });
});
