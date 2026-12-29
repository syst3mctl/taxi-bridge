# AI Caller-ის სწრაფი აღდგენა

ამ საქაღალდეში ინახება 2026-12-29-ის გამოქვეყნებული ვერსია (v3). გასაღებები აქ არ წერია და არც უნდა ჩაიწეროს: ეს რეპოზიტორი საჯაროა.

| ფაილი | რა არის |
|---|---|
| `workflow-4557.json` | workflow: ნაბიჯები, ტექსტები, გადასვლები (AI Caller-იდან ჩამოტვირთული) |
| `tools.json` | 5 ხელსაწყო პარამეტრებით |
| `settings.json` | მოდელები, ხმა, ტელეფონის ნომერი |
| `restore.mjs` | სკრიპტი, რომელიც დანარჩენს თვითონ ავსებს |

## 0. ჯერ Nika-ს სთხოვეთ ბაზის შენახვა

AI Caller ყოველღამე აკეთებს ბაზის ასლს (Platform Settings → Backups and storage). თუ usectl წაშლამდე ახალ ასლს გააკეთებს და მერე აღადგენს, ხელით არაფრის შევსება არ უნდა დაგვჭირდეს. დარწმუნდით, რომ ასლი წაშლას გადაურჩება. ქვემოთ აღწერილი გზა მაშინ გჭირდებათ, თუ ბაზა დაიკარგა.

## 1. გასაღებები (ხელით, მხოლოდ თქვენ)

| სად | რა |
|---|---|
| Models → LLM | usectl AI-ის გასაღები (`AI_API_KEY`). Provider OpenAI, Base Url `https://agent.usectl.com/v1`, მოდელი `qwen3-14b` |
| Models → Voice და Transcriber | ElevenLabs-ის გასაღები, შეზღუდვების გარეშე (ორივეგან ერთი) |
| Tools → Authentication | სახელი `bridge-api`, ტიპი Bearer token, bridge-ის გასაღები (`BRIDGE_API_KEY`) |
| Telephony | სახელი `Twilio US 845`, Twilio-ს Account SID და Auth Token |

## 2. დანარჩენი: ერთ-ერთი გზა

**ა) სკრიპტით.** საჭიროა AI Caller-ის API გასაღები. პანელში მისი შექმნის ღილაკი არ ჩანს, ამიტომ usectl-ს უნდა სთხოვოთ.

```
AI_CALLER_API_KEY=... node ai-caller/restore.mjs           # მხოლოდ აჩვენებს, რა აკლია
AI_CALLER_API_KEY=... node ai-caller/restore.mjs --apply   # ქმნის, რაც აკლია, და აქვეყნებს
```

სკრიპტი არსებულს არ ცვლის და არ შლის; განმეორებით გაშვება უსაფრთხოა.

**ბ) პანელიდან, API გასაღების გარეშე.**

1. Tools: შექმენით 5 ხელსაწყო `tools.json`-ის მიხედვით, ყველას მიუთითეთ `bridge-api`.
2. Agents → Upload Agent Definition → `workflow-4557.json`.
3. ნაბიჯებში თავიდან მონიშნეთ ხელსაწყოები, რადგან მათი ID-ები ახალი იქნება:
   - start call: Check ride status
   - Book ride: Get fare quote, Book a ride, Change ride
   - Change ride: Change ride, Check ride status
   - Cancel ride: Cancel ride, Check ride status
   - Ride status: Check ride status
4. Save, შემდეგ Publish.
5. Telephony: დაამატეთ `+18458435555`, Inbound workflow = Workflow-4557.

## 3. შემოწმება

- [ ] Test Chat: ფასი → შეკვეთა → სტატუსი → გაუქმება
- [ ] Twilio-ში ნომრის Voice webhook: `https://taxi-call-center-master-aicaller.usectl.com/api/v1/telephony/inbound/run`
- [ ] ერთი საცდელი ზარი

სკრიპტი შემოწმებულია მხოლოდ იმიტაციაზე, ცოცხალ AI Caller-ზე ჯერ არ გაშვებულა.
