# AI Caller setup for the taxi line

Dashboard: https://taxi-call-center-master-aicaller.usectl.com

## 1. Models (Models page)

| Tab | Provider | Key |
|---|---|---|
| Voice | ElevenLabs, model `eleven_flash_v2_5`, pick an English voice | ElevenLabs API key |
| LLM | OpenAI (`gpt-4.1` or `gpt-4.1-mini`), or the usectl AI addon: Base URL `https://agent.usectl.com/v1` + its key (to be checked) | LLM key |
| Transcriber | Deepgram | Deepgram key |

## 2. Tools (Tools page → Create Tool → HTTP API)

For every tool: Method `POST`, Timeout `30000` (creating a trip takes up to ~15 s), Authentication: header
`X-Bridge-Key` = the bridge's `BRIDGE_API_KEY`. Endpoint = bridge URL + path.

| Tool name | Path | Description for the LLM | Parameters | Custom message |
|---|---|---|---|---|
| Get fare quote | `/tools/quote` | Get the price and travel time between two addresses. Use it before booking when the caller gives a drop-off. Creates nothing. | `pickup_address` (string, required), `dropoff_address` (string, required), `pickup_time` (string, ISO 8601, optional) | "One moment, let me check the price." |
| Book a ride | `/tools/create-trip` | Create a taxi trip after the caller has confirmed pickup, drop-off, time and price. A dispatcher assigns the driver. | `customer_phone` (string, required: the caller's number), `pickup_address` (required), `dropoff_address`, `pickup_time` (ISO 8601, only for a later ride), `customer_name`, `notes` | "Booking that for you now." |
| Check ride status | `/tools/trip-status` | Tell the caller the status of their ride. | `customer_phone` (required), `trip_id` | "Let me check on your ride." |
| Change ride | `/tools/change-trip` | Change the caller's ride: the pickup address, the drop-off address or the pickup time. Call it only after the caller confirms the change. Returns the new fare. | `customer_phone` (required), `trip_id`, `new_pickup_address`, `new_dropoff_address`, `new_pickup_time` (ISO 8601) | "One moment, updating your ride." |
| Cancel ride | `/tools/cancel-trip` | Cancel the caller's ride, only after they clearly confirm they want it canceled. | `customer_phone` (required), `trip_id`, `reason` | "Okay, canceling it now." |

The existing empty tool "Trip" can be reused for "Book a ride" or deleted.
If the platform offers a variable for the caller's phone number (caller ID),
map `customer_phone` to it; otherwise the agent asks for it.

## 3. Workflow (Voice Agents → Workflow-4557)

Start node prompt (replace the default one):

```
# Role
You are the phone dispatcher of a taxi company. You speak English. This is a
voice call: keep every answer to one or two short sentences.

# What you can do
- Book a ride now or for later.
- Tell the caller the status of their ride.
- Change the caller's ride (pickup, drop-off or time).
- Cancel the caller's ride.
Anything else (lost items, complaints, payments, driver questions): say a
dispatcher will call them back, and note it.

# Booking
1. Ask for the pickup address (street and number, or a place name, and city).
2. Ask where they are going. A drop-off is optional, but ask once.
3. Ask if the ride is for now or for a later time. For later, get the date and time.
4. If there is a drop-off, call "Get fare quote" and tell them the price and time.
5. Read back pickup, drop-off, time and price, and ask them to confirm.
6. Only after a clear yes, call "Book a ride". Use the caller's phone number.
7. Tell them the ride is booked and a driver will be assigned shortly. Give no driver name or arrival time; you do not know them yet.

# Status, change and cancel
- Use the caller's phone number. If the tool says there are several rides, ask which one (by pickup address).
- To change a ride, ask what should change, read the change back, and call "Change ride" only on a clear yes. Tell them the new fare the tool returns.
- Before canceling, ask "Are you sure you want to cancel the ride from <pickup>?" and cancel only on a clear yes.

# Rules
- Never invent prices, times, drivers or trip details; only say what a tool returned.
- If a tool says an address was not found or is not precise, ask the caller to repeat it with the street and city.
- If a tool fails, apologise and say a dispatcher will call them back.
- Spell back numbers and addresses slowly.
- Start the call with: "Hello, thanks for calling. Do you need a ride?"
```

Suggested nodes after the Start node: one Agent node per intent (Book, Change,
Cancel, Status) with the tools above attached, and an End Call node ("Thank you, have a
good day."). A Webhook node can later report each finished call to the admin.

## 4. Test

Use "Test Agent" in the browser (no telephony needed) against **staging**.
Check in https://myride-staging.web.app that the trip appears as searching with
the note "Booked by AI phone agent.", then cancel it by voice.
