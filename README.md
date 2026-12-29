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
- Every trip gets the note "Booked by AI phone agent." ("AI text agent" for texts) so the dispatcher can see it.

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

## Text messages

Customers text the taxi number and the AI answers. The bridge holds this
conversation itself; AI Caller handles only phone calls. It is **off until the
variables below are set**, and a missing one never affects the phone tools.

```
customer ─► Twilio ─► POST /sms/twilio ─► LLM (usectl ai addon) + the same booking handlers ─► reply through Twilio
```

- **Nothing happens without a "yes".** The model only collects details. The
  bridge checks them (`dry_run`), sends the exact offer with the price, and
  carries it out only after the customer agrees to that offer. Offers and
  results are written by code, not by the model.
- Book, change, cancel, status and other are separate flows with separate prompts (`src/sms/prompts.js`).
- The phone number is the one the text came from, so customers reach only their own rides.
- Texts are kept in the Realtime Database under `ai_sms_sessions` for about 24 hours,
  then deleted. No client rule opens that node; do not add one.
- STOP and HELP are answered by Twilio. `CANCEL` on its own is an opt-out word
  too, so the bridge never sees it as "cancel my ride" and could not reply.
- At most 40 texts an hour from one phone get an answer.
- Run one pod only: the order of texts is kept in memory.

| Name | Secret | Value |
|---|---|---|
| `AI_BASE_URL` | | `https://agent.usectl.com/v1` |
| `AI_API_KEY` | yes | Key of the usectl ai addon. |
| `AI_MODEL` | | Default `qwen3-14b`. |
| `TWILIO_ACCOUNT_SID` | | Account SID. |
| `TWILIO_AUTH_TOKEN` | yes | Checks incoming texts and sends replies. |
| `SMS_WEBHOOK_URL` | | Exactly the address entered in Twilio, e.g. `https://taxi-bridge.usectl.com/sms/twilio`. |
| `SMS_ALLOWED_PREFIXES` | | Default `+1`. Comma-separated. |
| `SMS_HELP_PHONE`, `SMS_BRAND` | | Default `(845) 843-5555`, `My Driver`. |

**Test without Twilio.** With only the two `AI_*` variables set, the bridge key opens a
simulator. It uses the real model and **creates real trips** in the configured project:

```
POST /sms/simulate   { "from": "+18455550142", "text": "taxi to JFK", "reset": true }
```

**Turning it on in Twilio** (after the A2P campaign is approved):

1. Set the number's (or its Messaging Service's) incoming message webhook to `SMS_WEBHOOK_URL`, HTTP POST.
2. In the Messaging Service's Advanced Opt-Out, set the opt-out reply to say the
   ride is not canceled, e.g. "You will get no more texts from My Driver. This does
   NOT cancel a ride. To cancel one, call (845) 843-5555, or reply START and then
   text: cancel my ride."
3. There, remove `YES` from the opt-in keywords, or Twilio may add its own reply
   when a customer answers our question with "yes".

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
