// The four tools the AI agent can call. Each returns plain JSON with a short
// "message" the agent can read out, plus the raw fields.

import { randomUUID, createHash } from "node:crypto";
import { normalizePhoneE164 } from "./phone.js";

const ACTIVE_STATUSES = new Set([
  "scheduled", "pending", "searching", "driver_assigned", "driver_accepted",
  "driver_found", "en_route_to_pickup", "arrived_at_pickup",
  "passenger_picked_up", "in_progress", "at_stop",
]);
// The AI may cancel only before the passenger is in the car.
const AI_CANCELABLE = new Set([
  "scheduled", "pending", "searching", "driver_assigned", "driver_accepted",
  "driver_found", "en_route_to_pickup", "arrived_at_pickup",
]);

const STATUS_TEXT = {
  scheduled: "booked for later",
  pending: "waiting for a driver",
  searching: "waiting for a driver",
  expired: "expired because no driver was assigned in time",
  driver_assigned: "being offered to a driver",
  driver_accepted: "accepted by a driver",
  driver_found: "accepted by a driver",
  en_route_to_pickup: "on the way: the driver is heading to the pickup",
  arrived_at_pickup: "the driver has arrived at the pickup",
  passenger_picked_up: "in progress",
  in_progress: "in progress",
  at_stop: "in progress, at a stop",
  completed: "completed",
  canceled: "canceled",
  failed: "failed",
};

export class ToolError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// Same call + same arguments -> same requestId, so a retried tool call never
// creates a second trip (the callables dedupe on requestId).
function requestIdFor(action, body) {
  if (!body.call_id) return randomUUID();
  const h = createHash("sha256").update(`${action}:${JSON.stringify(body)}`).digest("hex");
  return `aic-${h.slice(0, 32)}`;
}

function str(v) {
  return typeof v === "string" ? v.trim() : "";
}

export function createHandlers({ firebase, geocode }) {
  async function resolveAddress(label, text) {
    if (!text) throw new ToolError(400, "missing_address", `The ${label} address is missing.`);
    const place = await geocode(text);
    if (!place) {
      throw new ToolError(422, "address_not_found", `I could not find the ${label} address "${text}". Ask the caller to repeat it with the street and city.`);
    }
    if (!place.precise) {
      throw new ToolError(422, "address_not_precise", `The ${label} address "${text}" matched only "${place.address}". Ask the caller for a street address or a place name.`);
    }
    return place;
  }

  async function route(pickup, dropoff, departureIso) {
    const result = await firebase.callFunction("getCalculatedRoute", {
      pick_up_location: { latitude: pickup.lat, longitude: pickup.lng, address: pickup.address },
      ...(dropoff && {
        drop_off_location: { latitude: dropoff.lat, longitude: dropoff.lng, address: dropoff.address },
      }),
      intermediate_stops: [],
      ...(departureIso && { departure_time: departureIso }),
    });
    if (!result?.success || !result.data) {
      throw new ToolError(502, "route_failed", "The price could not be calculated right now.");
    }
    return result.data;
  }

  function parseWhen(v) {
    const s = str(v);
    if (!s) return null;
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) {
      throw new ToolError(400, "bad_time", `"${s}" is not a valid date and time (use ISO 8601).`);
    }
    if (d.getTime() <= Date.now()) {
      throw new ToolError(400, "time_in_past", "The pickup time must be in the future.");
    }
    return d.toISOString();
  }

  // POST /tools/quote  { pickup_address, dropoff_address, pickup_time? }
  async function quote(body) {
    const pickup = await resolveAddress("pickup", str(body.pickup_address));
    const dropoff = await resolveAddress("drop-off", str(body.dropoff_address));
    const when = parseWhen(body.pickup_time);
    const r = await route(pickup, dropoff, when);
    const fare = Math.round(Number(r.fare_amount ?? 0) * 100) / 100;
    return {
      pickup_address: pickup.address,
      dropoff_address: dropoff.address,
      fare_amount: fare,
      toll_amount: Math.round(Number(r.toll_amount ?? 0) * 100) / 100,
      distance_miles: Math.round(Number(r.total_distance_miles ?? 0) * 10) / 10,
      duration_minutes: Number(r.total_duration_minutes ?? 0),
      message: `From ${pickup.address} to ${dropoff.address}: about ${Math.round(r.total_duration_minutes)} minutes, ${Number(r.total_distance_miles).toFixed(1)} miles, fare $${fare.toFixed(2)}${r.has_tolls ? " plus tolls" : ""}.`,
    };
  }

  // POST /tools/create-trip
  // { customer_phone, pickup_address, dropoff_address?, pickup_time?, customer_name?, notes?, call_id? }
  // Creates the trip with NO driver: it waits for the dispatcher (status
  // "searching", or "scheduled" for a later pickup).
  async function createTrip(body) {
    const phone = normalizePhoneE164(body.customer_phone);
    if (!phone) throw new ToolError(400, "bad_phone", "A valid callback phone number is required.");
    const pickup = await resolveAddress("pickup", str(body.pickup_address));
    const dropoffText = str(body.dropoff_address);
    const dropoff = dropoffText ? await resolveAddress("drop-off", dropoffText) : null;
    const when = parseWhen(body.pickup_time);

    let r = null;
    if (dropoff) r = await route(pickup, dropoff, when);

    const noteParts = ["Booked by AI phone agent."];
    if (str(body.customer_name)) noteParts.push(`Name: ${str(body.customer_name)}.`);
    if (str(body.notes)) noteParts.push(str(body.notes));
    const notes = noteParts.join(" ").slice(0, 480);

    const result = await firebase.callFunction("adminCreateTrip", {
      requestId: requestIdFor("create", body),
      pickup: { address: pickup.address, lat: pickup.lat, lng: pickup.lng, placeId: pickup.placeId },
      drops: dropoff
        ? [{ address: dropoff.address, lat: dropoff.lat, lng: dropoff.lng, placeId: dropoff.placeId, stopOrder: 1 }]
        : [],
      clientId: "",
      clientPhoneNumber: phone,
      ...(when && { scheduledFor: when }),
      ...(r && {
        fareAmount: Math.round(Number(r.fare_amount ?? 0) * 100) / 100,
        hasTolls: !!r.has_tolls,
        tollAmount: Number(r.toll_amount ?? 0),
        isFixedPrice: !!r.is_fixed_price,
      }),
      notes,
      distance_mile: r ? Number(r.total_distance_miles ?? 0).toFixed(2) : "0",
      duration_minutes: r ? String(Math.round(Number(r.total_duration_minutes ?? 0))) : "0",
      ...(r?.google_maps_url && { directions_url: r.google_maps_url }),
    });

    return {
      trip_id: result.tripId,
      status: result.status,
      fare_amount: r ? Math.round(Number(r.fare_amount ?? 0) * 100) / 100 : null,
      message: when
        ? `The ride is booked for ${when}. A dispatcher will assign a driver.`
        : "The ride is created. A dispatcher will assign a driver shortly.",
    };
  }

  function describe(tripId, trip, live) {
    const status = String(live ? trip.status : trip.final_status ?? trip.status ?? "unknown");
    return {
      trip_id: tripId,
      status,
      pickup_address: trip.pickup?.address ?? null,
      dropoff_address: Array.isArray(trip.drops) && trip.drops.length ? trip.drops[trip.drops.length - 1].address : null,
      scheduled_for: trip.scheduled_date ?? null,
      has_driver: !!trip.driver_id,
      message: `The trip is ${STATUS_TEXT[status] ?? status}.`,
    };
  }

  async function loadOwnedTrip(body) {
    const phone = normalizePhoneE164(body.customer_phone);
    const tripId = str(body.trip_id);
    if (tripId) {
      const found = await firebase.readTrip(tripId);
      if (!found) throw new ToolError(404, "trip_not_found", "I could not find that trip.");
      // Only the phone that booked it may ask about it or cancel it.
      const owner = found.trip.client_phone_e164 ?? normalizePhoneE164(found.trip.client_phone);
      if (!phone || owner !== phone) {
        throw new ToolError(403, "not_your_trip", "That trip is not booked under this phone number.");
      }
      return { tripId, ...found };
    }
    if (!phone) throw new ToolError(400, "missing_lookup", "Give a trip_id or the caller's phone number.");
    const trips = (await firebase.findLiveTripsByPhone(phone)).filter((t) => ACTIVE_STATUSES.has(String(t.trip.status)));
    if (!trips.length) throw new ToolError(404, "no_active_trip", "There is no active trip under this phone number.");
    if (trips.length > 1) {
      return {
        many: trips.map((t) => describe(t.tripId, t.trip, true)),
      };
    }
    return { tripId: trips[0].tripId, live: true, trip: trips[0].trip };
  }

  // POST /tools/trip-status { customer_phone, trip_id? }
  async function tripStatus(body) {
    const t = await loadOwnedTrip(body);
    if (t.many) {
      return { trips: t.many, message: `There are ${t.many.length} active trips under this number. Ask which one.` };
    }
    return describe(t.tripId, t.trip, t.live);
  }

  // POST /tools/cancel-trip { customer_phone, trip_id?, reason?, call_id? }
  async function cancelTrip(body) {
    const t = await loadOwnedTrip(body);
    if (t.many) {
      return { trips: t.many, message: `There are ${t.many.length} active trips under this number. Ask which one to cancel, then call again with its trip_id.` };
    }
    const status = String(t.trip.status);
    if (!t.live || !AI_CANCELABLE.has(status)) {
      throw new ToolError(409, "not_cancelable", `This trip is ${STATUS_TEXT[status] ?? status} and cannot be canceled by phone. Offer to connect the caller to a dispatcher.`);
    }
    await firebase.callFunction("adminCancelTrip", {
      requestId: requestIdFor("cancel", body),
      tripId: t.tripId,
      reason: `Canceled by caller via AI phone agent${str(body.reason) ? `: ${str(body.reason)}` : ""}`.slice(0, 300),
    });
    return { trip_id: t.tripId, status: "canceled", message: "The trip is canceled." };
  }

  return { quote, createTrip, tripStatus, cancelTrip };
}
