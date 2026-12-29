// The tools the AI agent can call. Each returns plain JSON with a short
// "message" the agent can read out, plus the raw fields.
//
// create, change and cancel accept dry_run: true. Every check runs and the
// result is described, but nothing is written. The text agent uses it to show
// the customer exactly what a "yes" will do.

import { randomUUID, createHash } from "node:crypto";
import { normalizePhoneE164 } from "./phone.js";
import { parseLocalTime, speakTime } from "./time.js";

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

// The pickup may move only while no driver has accepted; the drop-off and the
// time may change any time before the passenger is in the car.
const AI_PICKUP_CHANGEABLE = new Set(["scheduled", "pending", "searching", "driver_assigned"]);

// The same ride "for now" asked again within this time is a repeated tool call,
// not a second ride. A ride for later is matched on its pickup time instead.
const REPEAT_WINDOW_MS = 10 * 60 * 1000;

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

function stopOf(s) {
  const lat = Number(s?.lat ?? s?.location?.latitude);
  const lng = Number(s?.lng ?? s?.location?.longitude);
  if (!s?.address || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { address: s.address, location: { latitude: lat, longitude: lng } };
}

// The trip's current route, pickup first. After an edit the server keeps the
// canonical stops in stop_progress (pickup/drops are the values at creation).
function routeStops(trip) {
  const sp = trip.stop_progress?.destinations;
  const raw = sp ? Object.values(sp) : [trip.pickup, ...(Array.isArray(trip.drops) ? trip.drops : [])];
  return raw.filter(Boolean).map(stopOf);
}

const agentName = (body) => (body.channel === "sms" ? "AI text agent" : "AI phone agent");

function str(v) {
  return typeof v === "string" ? v.trim() : "";
}

export function createHandlers({ firebase, geocode, timeZone = "America/New_York" }) {
  const creating = new Map(); // bookings in progress: key -> promise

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

  const localYear = (d = new Date()) => new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric" }).format(d);

  function parseWhen(v) {
    const s = str(v);
    if (!s) return null;
    const d = parseLocalTime(s, timeZone);
    if (!d) {
      throw new ToolError(400, "bad_time", `"${s}" is not a full date and time. Send the caller's local time as YYYY-MM-DDTHH:MM.`);
    }
    if (d.getTime() <= Date.now()) {
      // Naming the current time lets a model that guessed the date correct itself.
      throw new ToolError(400, "time_in_past", `${speakTime(d, timeZone)}, ${localYear(d)} is in the past. It is now ${speakTime(Date.now(), timeZone)}, ${localYear()}. Work out the date again from that and retry.`);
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
      ...(when && { pickup_time_local: speakTime(when, timeZone) }),
      message: `${when ? `For ${speakTime(when, timeZone)}: from` : "From"} ${pickup.address} to ${dropoff.address}: about ${Math.round(r.total_duration_minutes)} minutes, ${Number(r.total_distance_miles).toFixed(1)} miles, fare $${fare.toFixed(2)}${r.has_tolls ? " plus tolls" : ""}.`,
    };
  }

  // POST /tools/create-trip
  // { customer_phone, pickup_address, dropoff_address?, pickup_time?, customer_name?, notes?, call_id? }
  // Creates the trip with NO driver. A ride for now ("searching") is offered to
  // drivers by the server when auto dispatch is on, otherwise the dispatcher
  // assigns it; a ride for later ("scheduled") always waits for the dispatcher.
  //
  // The AI Caller may send the same booking twice (a timeout, or the model
  // calling the tool again), so a repeat returns the first ride:
  // - while the first call is still running, both share its result;
  // - after that, the ride is found among the phone's live trips.
  async function createTrip(body) {
    const phone = normalizePhoneE164(body.customer_phone);
    if (!phone) throw new ToolError(400, "bad_phone", "A valid callback phone number is required.");
    const key = JSON.stringify([phone, ...[body.pickup_address, body.dropoff_address, body.pickup_time].map((v) => str(v).toLowerCase()), !!body.dry_run]);
    const running = creating.get(key);
    if (running) return running;
    const p = bookTrip(body, phone);
    creating.set(key, p);
    try {
      return await p;
    } finally {
      creating.delete(key);
    }
  }

  async function findRepeat(phone, pickup, dropoff, when) {
    const trips = await firebase.findLiveTripsByPhone(phone);
    return trips.find(({ trip }) => {
      if (!AI_CANCELABLE.has(String(trip.status))) return false;
      const stops = routeStops(trip);
      if (stops[0]?.address !== pickup.address) return false;
      if ((stops.length > 1 ? stops[stops.length - 1]?.address : undefined) !== dropoff?.address) return false;
      const scheduled = trip.scheduled_date ? new Date(trip.scheduled_date).getTime() : null;
      if (when || scheduled !== null) return !!when && scheduled === new Date(when).getTime();
      return Date.now() - Number(trip.created_at) < REPEAT_WINDOW_MS;
    });
  }

  async function bookTrip(body, phone) {
    const pickup = await resolveAddress("pickup", str(body.pickup_address));
    const dropoffText = str(body.dropoff_address);
    const dropoff = dropoffText ? await resolveAddress("drop-off", dropoffText) : null;
    const when = parseWhen(body.pickup_time);

    const repeat = await findRepeat(phone, pickup, dropoff, when);
    if (repeat) {
      const fare = Number(repeat.trip.fare_amount);
      return {
        trip_id: repeat.tripId,
        pickup_address: pickup.address,
        dropoff_address: dropoff?.address ?? null,
        status: String(repeat.trip.status),
        already_booked: true,
        fare_amount: dropoff && Number.isFinite(fare) ? Math.round(fare * 100) / 100 : null,
        ...(when && { pickup_time_local: speakTime(when, timeZone) }),
        message: "This ride is already booked, so no second one was created. If the caller wants an extra car for the same trip, say a dispatcher will call them back.",
      };
    }

    let r = null;
    if (dropoff) r = await route(pickup, dropoff, when);

    if (body.dry_run) {
      return {
        dry_run: true,
        pickup_address: pickup.address,
        dropoff_address: dropoff?.address ?? null,
        fare_amount: r ? Math.round(Number(r.fare_amount ?? 0) * 100) / 100 : null,
        has_tolls: !!r?.has_tolls,
        duration_minutes: r ? Math.round(Number(r.total_duration_minutes ?? 0)) : null,
        ...(when && { pickup_time_local: speakTime(when, timeZone) }),
        message: "Nothing is booked yet.",
      };
    }

    const noteParts = [`Booked by ${agentName(body)}.`];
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
      ...(when && { pickup_time_local: speakTime(when, timeZone) }),
      message: when
        ? `The ride is booked for ${speakTime(when, timeZone)}. A dispatcher will assign a driver.`
        : "The ride is created. We are looking for a driver now.",
    };
  }

  function describe(tripId, trip, live) {
    const status = String(live ? trip.status : trip.final_status ?? trip.status ?? "unknown");
    const stops = routeStops(trip);
    const pickupTime = trip.scheduled_date ? speakTime(trip.scheduled_date, timeZone) : null;
    return {
      trip_id: tripId,
      status,
      pickup_address: stops[0]?.address ?? trip.pickup?.address ?? null,
      dropoff_address: stops.length > 1 ? stops[stops.length - 1]?.address ?? null : null,
      scheduled_for: trip.scheduled_date ?? null,
      ...(pickupTime && { pickup_time_local: pickupTime }),
      has_driver: !!trip.driver_id,
      message: `The trip is ${STATUS_TEXT[status] ?? status}${status === "scheduled" && pickupTime ? `, for ${pickupTime}` : ""}.`,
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
    if (body.dry_run) return { ...describe(t.tripId, t.trip, true), dry_run: true };
    await firebase.callFunction("adminCancelTrip", {
      requestId: requestIdFor("cancel", body),
      tripId: t.tripId,
      reason: `Canceled by caller via ${agentName(body)}${str(body.reason) ? `: ${str(body.reason)}` : ""}`.slice(0, 300),
    });
    return { trip_id: t.tripId, status: "canceled", message: "The trip is canceled." };
  }

  // POST /tools/change-trip
  // { customer_phone, trip_id?, new_pickup_address?, new_dropoff_address?, new_pickup_time?, call_id? }
  // Uses adminEditTrip; the server recomputes route and fare itself.
  async function changeTrip(body) {
    const newPickupText = str(body.new_pickup_address);
    const newDropoffText = str(body.new_dropoff_address);
    const newTimeText = str(body.new_pickup_time);
    if (!newPickupText && !newDropoffText && !newTimeText) {
      throw new ToolError(400, "nothing_to_change", "Ask the caller what to change: the pickup address, the drop-off address or the pickup time.");
    }
    const t = await loadOwnedTrip(body);
    if (t.many) {
      return { trips: t.many, message: `There are ${t.many.length} active trips under this number. Ask which one to change, then call again with its trip_id.` };
    }
    const status = String(t.trip.status);
    if (!t.live || !AI_CANCELABLE.has(status)) {
      throw new ToolError(409, "not_changeable", `This trip is ${STATUS_TEXT[status] ?? status} and cannot be changed by phone. Offer to connect the caller to a dispatcher.`);
    }
    if (newPickupText && !AI_PICKUP_CHANGEABLE.has(status)) {
      throw new ToolError(409, "pickup_locked", "A driver has already accepted this trip, so the pickup address cannot be changed by phone. Offer to connect the caller to a dispatcher.");
    }
    const when = newTimeText ? parseWhen(newTimeText) : null;
    if (when && status !== "scheduled") {
      throw new ToolError(409, "time_locked", "This ride was booked for now, not for a later time, so its time cannot be moved. If the caller wants a later ride, offer to cancel this one and book a new one.");
    }

    const edits = {};
    const current = routeStops(t.trip);
    let pickupAddress = current[0]?.address ?? null;
    let dropoffAddress = current.length > 1 ? current[current.length - 1]?.address ?? null : null;
    if (newPickupText || newDropoffText) {
      const pickup = newPickupText ? await resolveAddress("pickup", newPickupText) : null;
      const dropoff = newDropoffText ? await resolveAddress("drop-off", newDropoffText) : null;
      const stops = [...current];
      if (pickup) stops[0] = { address: pickup.address, location: { latitude: pickup.lat, longitude: pickup.lng } };
      if (dropoff) {
        const d = { address: dropoff.address, location: { latitude: dropoff.lat, longitude: dropoff.lng } };
        if (stops.length < 2) stops.push(d);
        else stops[stops.length - 1] = d;
      }
      if (stops.length < 2) {
        throw new ToolError(409, "no_dropoff", "This trip has no drop-off yet. Ask the caller where they are going, then change the drop-off address.");
      }
      if (stops.some((s) => !s)) {
        throw new ToolError(409, "stops_unreadable", "This trip's stops could not be read. Offer to connect the caller to a dispatcher.");
      }
      edits.destinations = stops;
      pickupAddress = stops[0].address;
      dropoffAddress = stops[stops.length - 1].address;
    }
    if (when) edits.scheduledDate = when;

    if (body.dry_run) {
      // The server recomputes the fare on the real edit; this is the same
      // calculation, shown only when there are no stops in between to miss.
      let fare = null;
      if (edits.destinations?.length === 2) {
        const [a, b] = edits.destinations.map((s) => ({ address: s.address, lat: s.location.latitude, lng: s.location.longitude }));
        const r = await route(a, b, when ?? t.trip.scheduled_date ?? null);
        fare = Math.round(Number(r.fare_amount ?? 0) * 100) / 100;
      }
      return {
        dry_run: true,
        trip_id: t.tripId,
        pickup_address: pickupAddress,
        dropoff_address: dropoffAddress,
        changes_route: !!edits.destinations,
        ...(when && { pickup_time_local: speakTime(when, timeZone) }),
        fare_amount: fare,
        message: "Nothing is changed yet.",
      };
    }

    const result = await firebase.callFunction("adminEditTrip", {
      requestId: requestIdFor("change", body),
      tripId: t.tripId,
      edits,
      // Refused if a dispatcher changed the stops since we read them.
      ...(edits.destinations && { expectedStopRevision: Number(t.trip.stop_progress?.revision ?? 0) }),
    });
    const after = await firebase.readTrip(t.tripId);
    const rawFare = Number(after?.trip?.fare_amount);
    const fare = Number.isFinite(rawFare) ? Math.round(rawFare * 100) / 100 : null;

    const parts = [];
    if (edits.destinations) parts.push(`pickup ${pickupAddress}, drop-off ${dropoffAddress}`);
    if (when) parts.push(`pickup time ${speakTime(when, timeZone)}`);
    return {
      trip_id: t.tripId,
      status: result?.status ?? status,
      pickup_address: pickupAddress,
      dropoff_address: dropoffAddress,
      scheduled_for: when ?? t.trip.scheduled_date ?? null,
      fare_amount: fare,
      updated_fields: result?.updatedFields ?? [],
      message: `The trip is updated: ${parts.join("; ")}.${edits.destinations && fare !== null ? ` The new fare is $${fare.toFixed(2)}.` : ""}`,
    };
  }

  return { quote, createTrip, tripStatus, cancelTrip, changeTrip };
}
