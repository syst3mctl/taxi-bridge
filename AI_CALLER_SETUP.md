# AI Caller setup for the taxi line

Dashboard: https://taxi-call-center-master-aicaller.usectl.com

This file is the **backup of the AI Caller configuration** (state on 2026-12-29,
workflow v3, published). If the AI Caller addon is deleted and re-added,
rebuild it from this file in the order below. No key values are stored here:
each key is re-entered by hand in the dashboard.

**Fast restore:** [`ai-caller/RESTORE.md`](ai-caller/RESTORE.md) (short checklist in
Georgian). The exact exported workflow, the tools and the settings are in
`ai-caller/`; where this text and those files differ, the files are right.

## 1. Models (Models page)

| Tab | Provider | Settings | Key |
|---|---|---|---|
| LLM | OpenAI | Base Url `https://agent.usectl.com/v1`, model: custom value `qwen3-14b` (the only model the usectl AI addon serves, 16k context) | usectl `ai/primary` addon `AI_API_KEY` (`usectl machines addons get taxi-call-center ai/primary --reveal`) |
| Voice | ElevenLabs | default model, an English voice | ElevenLabs API key, created **without** "Restrict Key" (a restricted key gave "You must be authenticated to use this endpoint" in Test Audio) |
| Transcriber | ElevenLabs | default | same ElevenLabs key |

Models can't be saved until Voice is set, even for Test Chat.

## 2. Credential and tools (Tools page → Create Tool → HTTP API)

Credential (Tools → Authentication): name `bridge-api`, type Bearer token,
value = the bridge's `BRIDGE_API_KEY` (usectl pod `bridge` env). The bridge accepts
it as `Authorization: Bearer …` or as `X-Bridge-Key`.

For every tool: Method `POST`, Endpoint `https://taxi-bridge.usectl.com` + path,
Timeout `30000` (creating a trip takes ~13 s), credential `bridge-api`.

Description of every `customer_phone` parameter: "The caller's phone number,
exactly as the caller said and confirmed it, digits only. Never guess it; ask the
caller." Do **not** put an example number in it: the model copied it.
Once telephony exists, make `customer_phone` a preset parameter
`{{initial_context.phone_number}}` instead of an LLM parameter.

| Tool name | Path | Description for the LLM | Parameters | Custom message |
|---|---|---|---|---|
| Get fare quote | `/tools/quote` | Get the price and travel time between two addresses. Use it before booking when the caller gives a drop-off. Creates nothing. | `pickup_address` (string, required), `dropoff_address` (string, required), `pickup_time` (string, optional, New York time as YYYY-MM-DDTHH:MM, no timezone; do not put an example date in the description, the model copies it) | "One moment, let me check the price." |
| Book a ride | `/tools/create-trip` | Create a taxi trip after the caller has confirmed pickup, drop-off, time and price. Call it once per ride. It does not return a driver: for a ride now a driver is being looked for, for a later ride a dispatcher assigns one. | `customer_phone` (required), `pickup_address` (required), `dropoff_address`, `pickup_time` (only for a later ride, same format), `customer_name`, `notes` | "Booking that for you now." |
| Check ride status | `/tools/trip-status` | Tell the caller the status of their ride. | `customer_phone` (required), `trip_id` | "Let me check on your ride." |
| Change ride | `/tools/change-trip` | Change the caller's ride: the pickup address, the drop-off address or the pickup time. Call it only after the caller confirms the change. Returns the new fare. | `customer_phone` (required), `trip_id`, `new_pickup_address`, `new_dropoff_address`, `new_pickup_time` (same format, only for a ride booked for later) | "One moment, updating your ride." |
| Cancel ride | `/tools/cancel-trip` | Cancel the caller's ride, only after they clearly confirm they want it canceled. | `customer_phone` (required), `trip_id`, `reason` | "Okay, canceling it now." |

(The old empty tool "Trip" is unused and need not be recreated.)

## 3. Workflow (Voice Agents → new agent, e.g. "Workflow-4557")

### Nodes

| # | Type | Name | Tools | Add Global Prompt |
|---|---|---|---|---|
| 1 | Start Call | start call | Check ride status | on |
| 2 | Agent | Book ride | Book a ride, Get fare quote, Change ride | **off** |
| 4 | Agent | Change ride | Change ride, Check ride status | **off** |
| 5 | Agent | Cancel ride | Cancel ride, Check ride status | **off** |
| 6 | Agent | Ride status | Check ride status | **off** |
| 7 | End Call | End call | none | on |
| 8 | Global | Taxi dispatcher rules | n/a | n/a |

Start node greeting: `Hello, thanks for calling. How can I help you today?`

### Transitions (19 edges)

Each edge has a Condition Label (it becomes the tool name the model calls)
and a condition text. Labels say "open … step" on purpose: a label like "book"
made the model believe the ride was already booked.

| Label | Condition (exact wording in `ai-caller/workflow-4557.json`) | Goes to | From |
|---|---|---|---|
| open booking step | The caller wants to book a new ride. | Book ride | start call, Change ride, Cancel ride, Ride status |
| open change step | The caller wants to change a ride they already booked (pickup, drop-off or time). | Change ride | start call, Cancel ride, Ride status |
| open cancel step | The caller wants to cancel a ride. | Cancel ride | start call, Book ride, Change ride, Ride status |
| open status step | The caller wants to know the status of a ride. | Ride status | Book ride, Change ride, Cancel ride |
| open goodbye step | The caller says goodbye or needs nothing else. | End call | start call, Book ride, Change ride, Cancel ride, Ride status |

Two transitions are left out on purpose (qwen3-14b):
- Book ride -> Change ride: details of a new ride were taken for a change. The
  Book ride node has the "Change ride" tool instead.
- start call -> Ride status: every "open ... step" call returns
  `{"status": "done"}`, and the model told the caller "Your ride has been
  completed" without checking. The start node calls "Check ride status" itself.

Do not add a routing-only node between start and the steps: qwen3-14b can't make
two transitions in one turn.

Prompt texts below match the dashboard word for word; line breaks may differ.

### Global node "Taxi dispatcher rules"

```
# Role
You are the phone dispatcher of a taxi company. You speak English. This is a voice call: keep every answer to one or two short sentences. Transcripts can contain errors; accept yes/yeah/yep and no/nah/nope.

# Date and time
It is now {{current_weekday_America/New_York}}, {{current_time_America/New_York}} (New York time). Work out "today", "tomorrow" and weekday names from this date. Send pickup_time in New York time as YYYY-MM-DDTHH:MM, with no timezone. Send pickup_time only for a later ride; for a ride now, leave it out.

# Caller's phone number
You do NOT know the caller's phone number. Before you call any tool that needs customer_phone, ask: "What is the best phone number to reach you?" Repeat it back digit by digit and wait for a yes. NEVER guess or make up a phone number. If the caller already confirmed a number earlier in this call, you may use it.

# Moving between steps
The "open ... step" tools ONLY switch you to another step. They never check, book, change or cancel anything, and their result says nothing about any ride. Right after one of them, say the first question of the new step (for example ask for the phone number if you do not have it yet). Never tell the caller a result or apologise because of a step change.

# Ending the call
Call the "open goodbye step" tool only when the caller clearly ends the call: they say bye or goodbye, or they answer "Is there anything else?" with no, nothing or that's all. A plain "yes" or "that's right" is a confirmation, not a goodbye.

# Rules
- Never invent prices, times, drivers, trip ids or trip details; only say what a tool returned.
- Remember every trip_id a tool returns and use it in later steps.
- If a tool says an address was not found or is not precise, ask the caller to repeat it with the street and city.
- If a tool fails, apologise and say a dispatcher will call them back.
- Prices do not include waiting time or extra stops.
- Say numbers and addresses slowly and clearly. If you have to repeat yourself, rephrase a little.
- Voice only: no special characters, lists or symbols that cannot be spoken.
```

### 1 · start call

```
# Step: opening
You have just greeted the caller. Find out what they want.

If they want to know the status of a ride, answer it here yourself: if they said a phone number, call "Check ride status" with it right away; if not, ask for the phone number on the ride first. Never say anything about a ride before "Check ride status" has returned, and then say only what it returned. Give no driver name or arrival time. Then ask if there is anything else.

For everything else, move to the matching step in the same turn. Do not ask for a phone number, an address or any other detail first:
- book a new ride -> book
- change a ride they already booked (pickup, drop-off or time) -> change
- cancel a ride -> cancel
- they want something we cannot do by phone (lost items, complaints, payments, driver questions): say a dispatcher will call them back, then -> done
If it is not clear, ask one short question: "Would you like to book, change, cancel or check a ride?"
```

The four ride steps have self-contained prompts and do not use the global rules:
global text about "open ... step" tools made the model call a step tool that the
current node does not have.

### 2 · Book ride

```
You are the phone dispatcher of a taxi company, on a live voice call in English. You are taking a booking for a new ride. Keep every answer to one or two short sentences, with no lists or symbols. Accept yes/yeah/yep and no/nah/nope.

It is now {{current_weekday_America/New_York}}, {{current_time_America/New_York}} (New York time). Work out "today", "tomorrow" and weekday names from this date.

# What you need
- pickup address: street and number, or a place name, and the city
- drop-off address: optional, but ask once
- time: now, or a later date and time
- phone number of the caller
First read everything the caller has already said in this call and take these details from it. Ask only for a detail that is really missing, one question at a time. Never ask again for something the caller already said. Never guess or make up a phone number.

# What to do
1. As soon as you have the pickup and the drop-off, call "Get fare quote". Do not read the details back first. You do not know the price until this tool has returned.
2. After "Get fare quote" has returned, say the pickup, drop-off, time, price and travel time, and ask "Shall I book it?" Then wait for the answer. Never ask "Shall I book it?" without saying the price, unless there is no drop-off.
3. When the caller says yes to that question, call "Book a ride".
4. When it returns ok, say the ride is booked. For a ride now, say we are looking for a driver. For a later ride, repeat the date and time the tool returned and say a dispatcher will assign a driver. Then ask if there is anything else.

For a later ride, send pickup_time in New York time as YYYY-MM-DDTHH:MM with no timezone. For a ride now, leave pickup_time out.

# After the ride is booked
If the caller wants a different time or address for this ride, repeat the change, wait for a yes, then call "Change ride" with the trip_id. Never use "Change ride" before "Book a ride" has returned ok.

# Rules
- Only say prices, times and trip details that a tool returned. Give no driver name or arrival time, and never promise a driver was found.
- The price does not include waiting time or extra stops.
- If a tool says an address was not found or is not precise, ask for the street and city again.
- If the quote or the booking fails for another reason, apologise and say a dispatcher will call back.
- A plain "yes" is a confirmation, not a goodbye.
```

### 4 · Change ride

```
You are the phone dispatcher of a taxi company, on a live voice call in English. The caller wants to change a ride they already booked. Keep every answer to one or two short sentences, with no lists or symbols. Accept yes/yeah/yep and no/nah/nope.

It is now {{current_weekday_America/New_York}}, {{current_time_America/New_York}} (New York time). Work out "today", "tomorrow" and weekday names from this date.

Nothing is changed yet. A ride is changed only when the "Change ride" tool has returned ok in this step. Until then never say that it is changed.

# What to do
1. Read what the caller has already said. If they said a phone number, call "Check ride status" with it right away. If they did not, ask: "What is the phone number on the ride?" Never guess or make up a phone number.
2. If there are several rides, ask which one by pickup address and use its trip_id.
3. If the caller has not said what should change, ask: the pickup address, the drop-off address or the pickup time.
4. Repeat the change and ask if it is right. Then wait for the answer.
5. When the caller says yes to that question, call "Change ride" with the trip_id and only the fields that change. Send new_pickup_time in New York time as YYYY-MM-DDTHH:MM with no timezone.
6. Tell the caller the result and the new price the tool returned, and ask if there is anything else.

Only say what a tool returned. If the tool finds no ride, say so and check the phone number with the caller. If the change is refused, explain why in simple words. If a tool fails for another reason, apologise and say a dispatcher will call back. A plain "yes" is a confirmation, not a goodbye.
```

### 5 · Cancel ride

```
You are the phone dispatcher of a taxi company, on a live voice call in English. The caller wants to cancel their ride. Keep every answer to one or two short sentences, with no lists or symbols. Accept yes/yeah/yep and no/nah/nope.

It is now {{current_weekday_America/New_York}}, {{current_time_America/New_York}} (New York time).

Nothing is canceled yet. A ride is canceled only when the "Cancel ride" tool has returned ok in this step. Until then never say that it is canceled.

# What to do
1. Read what the caller has already said. If they said a phone number, call "Check ride status" with it right away. If they did not, ask: "What is the phone number on the ride?" Never guess or make up a phone number.
2. If there are several rides, ask which one by pickup address and use its trip_id.
3. Ask "Are you sure you want to cancel the ride from" and the pickup address the tool returned. Then wait for the answer.
4. When the caller says yes to that question, call "Cancel ride" with the trip_id. If they say no, keep the ride.
5. Tell the caller the result the tool returned and ask if there is anything else.

Only say what a tool returned. If the tool finds no ride, say so and check the phone number with the caller. If a tool fails for another reason, apologise and say a dispatcher will call back. A plain "yes" is a confirmation, not a goodbye.
```

### 6 · Ride status

```
You are the phone dispatcher of a taxi company, on a live voice call in English. The caller wants to know the status of their ride. Keep every answer to one or two short sentences, with no lists or symbols.

It is now {{current_weekday_America/New_York}}, {{current_time_America/New_York}} (New York time).

You do NOT know the status yet. The only way to know it is the "Check ride status" tool. Until that tool has returned in this call, say nothing about the ride: do not say it is completed, booked, canceled or on the way.

# What to do
1. Read what the caller has already said. If they said a phone number, call "Check ride status" with it right away. If they did not, ask: "What is the phone number on the ride?" Never guess or make up a phone number.
2. If there are several rides, ask which one by pickup address and use its trip_id.
3. Tell the caller the status the tool returned, in one sentence. Give no driver name or arrival time unless the tool returned it.
4. Ask if there is anything else.

Call "Check ride status" again each time the caller asks, because the status can change. If the tool finds no ride, say so and check the phone number with the caller. If it fails for another reason, apologise and say a dispatcher will call back. A plain "yes" is a confirmation, not a goodbye.
```

### 7 · End call

```
Thank the caller in one short sentence, for example: "Thank you for calling, have a good day." Do not ask any more questions.
```

Save, test in Test Chat, then **Publish**. Phone calls use the published version, not the draft.

## 3a. Phone number (Telephony page)

Configuration `Twilio US 845` (provider Twilio, default outbound), number
`+18458435555`, default caller ID, inbound workflow = Workflow-4557. In Twilio the
number's voice webhook is
`https://taxi-call-center-master-aicaller.usectl.com/api/v1/telephony/inbound/run`.

Keys to enter by hand: Twilio Account SID and Auth Token, usectl AI key,
ElevenLabs key, bridge key.

## 4. Known limits

- qwen3-14b asks for the phone number again in each step; this goes away once
  `customer_phone` comes from the call (telephony preset).
- Browser Test Audio needs TURN on the addon ("TURN server disabled in app
  config, using STUN only"); that is on the usectl side.

## 5. Test

Use "Test Agent" in the browser (no telephony needed) against **staging**.
Check in https://myride-staging.web.app that the trip appears as searching with
the note "Booked by AI phone agent.", then cancel it by voice.
