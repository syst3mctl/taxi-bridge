import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { restore } from "../ai-caller/restore.mjs";

const file = (n) => JSON.parse(readFileSync(new URL(`../ai-caller/${n}`, import.meta.url)));
const settings = file("settings.json");

// Imitates the AI Caller endpoints the script uses (shapes taken from its openapi.json).
async function fakeAiCaller(t, { credentials = [{ uuid: "cred-new", name: "bridge-api" }], twilio = true } = {}) {
  const s = { tools: [], workflows: [], numbers: [], writes: [], published: [] };
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    const path = req.url.replace("/api/v1", "").split("?")[0];
    const send = (v, code = 200) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(v)); };
    if (req.headers["x-api-key"] !== "k") return send({ detail: "no" }, 401);
    if (req.method !== "GET") s.writes.push(`${req.method} ${path}`);
    const wf = path.match(/^\/workflow\/(?:fetch\/)?(\d+)/) && s.workflows.find((w) => w.id === Number(path.match(/\d+/)[0]));
    if (path === "/organizations/model-configurations/v2") return send({ configuration: { byok: { pipeline: settings.models } } });
    if (path === "/credentials/") return send(credentials);
    if (path === "/tools/" && req.method === "GET") return send(s.tools);
    if (path === "/tools/") { const tool = { ...body, tool_uuid: `new-${s.tools.length}` }; s.tools.push(tool); return send(tool); }
    if (path === "/workflow/fetch") return send(s.workflows);
    if (path === "/workflow/create/definition") { const w = { id: 7, status: "active", version_status: "draft", ...body }; s.workflows.push(w); return send(w); }
    if (path.startsWith("/workflow/fetch/")) return send(wf);
    if (path.endsWith("/validate")) return send({ is_valid: true, errors: [] });
    if (path.endsWith("/publish")) { wf.version_status = "published"; s.published.push(wf.id); return send({}); }
    if (path === "/organizations/telephony-configs") return send({ configurations: twilio ? [{ id: 3, name: "x", provider: "twilio" }] : [] });
    if (path.endsWith("/phone-numbers") && req.method === "GET") return send({ phone_numbers: s.numbers });
    if (path.endsWith("/phone-numbers")) { const n = { id: 1, address_normalized: body.address, ...body }; s.numbers.push(n); return send(n); }
    send({ detail: path }, 404);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return { s, run: (apply) => restore({ baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: "k", apply, log() {} }) };
}

test("restore: dry run changes nothing", async (t) => {
  const { s, run } = await fakeAiCaller(t);
  const { todo } = await run(false);
  assert.equal(todo.length, 7);
  assert.deepEqual(s.writes, []);
});

test("restore: an empty installation gets everything, a second run nothing", async (t) => {
  const { s, run } = await fakeAiCaller(t);
  const first = await run(true);
  assert.deepEqual(first.warnings, []);
  assert.equal(s.tools.length, 5);
  assert.ok(s.tools.every((x) => x.definition.config.credential_uuid === "cred-new"));
  const byId = Object.fromEntries(s.tools.map((x) => [x.tool_uuid, x.name]));
  const node = (name) => s.workflows[0].workflow_definition.nodes.find((n) => n.data.name === name);
  assert.deepEqual(node("Book ride").data.tool_uuids.map((id) => byId[id]).sort(), ["Book a ride", "Change ride", "Get fare quote"]);
  assert.deepEqual(node("start call").data.tool_uuids.map((id) => byId[id]), ["Check ride status"]);
  assert.deepEqual(s.published, [7]);
  assert.equal(s.numbers[0].inbound_workflow_id, 7);

  s.writes.length = 0;
  const second = await run(true);
  assert.deepEqual([second.todo, second.warnings, s.writes], [[], [], []]);
});

test("restore: stops before any change when the credential is missing", async (t) => {
  const { s, run } = await fakeAiCaller(t, { credentials: [] });
  await assert.rejects(run(true), /bridge-api/);
  assert.deepEqual(s.writes, []);
});

test("restore: leaves an edited workflow alone", async (t) => {
  const { s, run } = await fakeAiCaller(t, { twilio: false });
  await run(true);
  s.workflows[0].workflow_definition.nodes[0].data.prompt = "edited";
  s.workflows[0].version_status = "draft";
  s.writes.length = 0;
  const { warnings } = await run(true);
  assert.ok(warnings.some((w) => /differs/.test(w)));
  assert.deepEqual(s.writes, []);
});
