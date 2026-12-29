# taxi-bridge

A small service that sits between the **AI Caller** (voice agent) and the
**taxi Firebase backend**. The AI agent calls it as HTTP tools; it turns those
calls into the same Cloud Functions the admin panel uses.

```
caller ─► telephony ─► AI Caller (STT, LLM, ElevenLabs voice)
                         │  HTTP tools (X-Bridge-Key)
                         ▼
                   taxi-bridge  (usectl pod, machine taxi-call-center)
                         │  getCalculatedRoute / adminCreateTrip / adminCancelTrip
                         ▼
                   Firebase (myride-staging first, then myride-459114)
```

## Rules it keeps

- It never writes a trip status itself. Creating, changing and canceling go through
  `adminCreateTrip` / `adminEditTrip` / `adminCancelTrip` (SYSTEM_MAP: only the server changes a status).
- **The bridge never picks a driver.** A ride for now is created as `searching`:
  the server offers it to drivers when auto dispatch is on, otherwise the
  dispatcher assigns it. A ride for later is `scheduled` and the dispatcher
  assigns it.
- Price comes from `getCalculatedRoute`, the same call the admin "Add trip" dialog uses.
- A caller can see, change or cancel only trips booked under their own phone
  number, and only before the passenger is picked up. The pickup address can
  move only until a driver accepts; the time can move only on a ride booked
  for later. On a stop change the server recomputes route and fare.
- A repeated booking (same phone, route and pickup time; for a ride "now", within
  10 minutes) returns the existing trip with `already_booked: true` instead of
  creating a second one.
- Every trip gets the note "Booked by AI phone agent." so the dispatcher can see it.

## Endpoints

All `POST`, JSON body, header `X-Bridge-Key: <BRIDGE_API_KEY>`.

| Path | Body | Does |
|---|---|---|
| `/tools/quote` | `pickup_address`, `dropoff_address`, `pickup_time?` | Price, miles, minutes. Creates nothing. |
| `/tools/create-trip` | `customer_phone`, `pickup_address`, `dropoff_address?`, `pickup_time?` (local time, `YYYY-MM-DDTHH:MM`), `customer_name?`, `notes?`, `call_id?` | Creates the trip, no driver. |
| `/tools/trip-status` | `customer_phone`, `trip_id?` | Status of the caller's trip. |
| `/tools/change-trip` | `customer_phone`, `trip_id?`, `new_pickup_address?`, `new_dropoff_address?`, `new_pickup_time?` (local time, `YYYY-MM-DDTHH:MM`), `call_id?` | Changes the caller's trip; returns the new fare. |
| `/tools/cancel-trip` | `customer_phone`, `trip_id?`, `reason?`, `call_id?` | Cancels the caller's trip. |
| `GET /healthz` | | Liveness. |

Errors come back as `{ ok: false, error, message }`; `message` is written so
the agent can act on it (e.g. ask for the address again).

## Configuration (environment variables)

| Name | Secret | Value |
|---|---|---|
| `BRIDGE_API_KEY` | yes | Long random string; the same value goes into each AI Caller tool's Authentication. |
| `FIREBASE_PROJECT_ID` | | `myride-staging` (staging) |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | yes | Whole JSON of a service account of that project (Firebase console → Project settings → Service accounts → Generate new private key). |
| `FIREBASE_DATABASE_URL` | | RTDB URL of that project. |
| `FIREBASE_WEB_API_KEY` | | The project's Web API key (public, same as in the apps' config). |
| `GOOGLE_MAPS_API_KEY` | yes | Key with the Geocoding API enabled. |
| `SERVICE_TIMEZONE` | | Default `America/New_York`. Pickup times without an offset (or with `Z`) are read as local time here, and read back in it. |
| `GEOCODE_REGION` | | Default `us`. |
| `GEOCODE_BOUNDS` | | Optional `swLat,swLng|neLat,neLng` of the service area. |
| `BOT_UID` | | Default `ai-caller-bot`. The Firebase Auth user the bridge signs in as (claim `role: admin`); created on first use. |
| `FUNCTIONS_BASE_URL` | | Default `https://us-central1-<project>.cloudfunctions.net`. |

## Run and test

```
npm install
npm test          # with a fake Firebase, no network
npm start         # needs the variables above
```

## Deploy on usectl (not done yet; needs the owner's go-ahead)

```
# the code must be in a GitHub repo first
usectl machines pods create taxi-call-center bridge \
  --repo https://github.com/<owner>/taxi-bridge --port 8080 --domain taxi-bridge
usectl machines envs taxi-call-center bridge FIREBASE_PROJECT_ID=myride-staging ...
usectl machines envs protect taxi-call-center bridge protect BRIDGE_API_KEY FIREBASE_SERVICE_ACCOUNT_JSON GOOGLE_MAPS_API_KEY
usectl machines deploy taxi-call-center bridge
```

The AI Caller runs in the same machine, so the pod could also stay private and
be called by its internal name; a domain is only needed if the AI Caller cannot
reach sibling pods.

## AI Caller setup

See `AI_CALLER_SETUP.md`.
