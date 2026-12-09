import { test } from "node:test";
import assert from "node:assert/strict";
import { createHandlers } from "../src/handlers.js";
import { createApp } from "../src/app.js";
import { normalizePhoneE164 } from "../src/phone.js";

const KEY = "test-key";

function fakeFirebase() {
  const calls = [];
  const trips = {
    t1: { status: "searching", client_phone_e164: "+12125550100", pickup: { address: "A" }, drops: [{ address: "B" }] },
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
