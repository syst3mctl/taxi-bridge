// Rebuilds the AI Caller setup from the files in this folder: 5 tools, the workflow, the number routing.
//   AI_CALLER_API_KEY=... node ai-caller/restore.mjs            shows what is missing, changes nothing
//   AI_CALLER_API_KEY=... node ai-caller/restore.mjs --apply    creates what is missing
// It never changes or deletes anything that already exists, and it is safe to run again.
// Provider keys are not handled here: enter them in the dashboard first (see RESTORE.md).
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";

const DEFAULT_URL = "https://taxi-call-center-master-aicaller.usectl.com";
const load = async (name) => JSON.parse(await readFile(new URL(name, import.meta.url), "utf8"));

// Tool ids differ on every installation, so the ids saved in the workflow are swapped for the new ones.
export function remapTools(definition, idMap) {
  const copy = structuredClone(definition);
  for (const node of copy.nodes) {
    if (!node.data.tool_uuids) continue;
    node.data.tool_uuids = node.data.tool_uuids.map((id) => {
      if (!idMap.has(id)) throw new Error(`Node "${node.data.name}" uses an unknown tool ${id}`);
      return idMap.get(id);
    });
  }
  return copy;
}

// What the agent does, without layout and other editor-only fields.
const essence = (def) => ({
  nodes: def.nodes
    .map(({ id, type, data }) => ({ id, type, name: data.name, prompt: data.prompt, greeting: data.greeting ?? null, global: data.add_global_prompt ?? null, tools: [...(data.tool_uuids ?? [])].sort() }))
    .sort((a, b) => a.id.localeCompare(b.id)),
  edges: def.edges.map(({ source, target, data }) => [source, target, data.label, data.condition].join("|")).sort(),
});

export async function restore({ baseUrl = DEFAULT_URL, apiKey, apply = false, log = console.log }) {
  if (!apiKey) throw new Error("Set AI_CALLER_API_KEY.");
  const api = async (method, path, body) => {
    const res = await fetch(`${baseUrl}/api/v1${path}`, {
      method,
      headers: { "X-API-Key": apiKey, ...(body && { "Content-Type": "application/json" }) },
      body: body && JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 500)}`);
    return text ? JSON.parse(text) : null;
  };
  const [tools, workflow, settings] = await Promise.all(["tools.json", "workflow-4557.json", "settings.json"].map(load));
  const todo = [];
  const warnings = [];
  const warn = (msg) => { warnings.push(msg); log(`!  ${msg}`); };
  const plan = (msg) => { todo.push(msg); log(`${apply ? "+ " : "? "} ${msg}`); };

  // Keys entered by hand
  const models = (await api("GET", "/organizations/model-configurations/v2"))?.configuration?.byok?.pipeline;
  for (const [kind, want] of Object.entries(settings.models)) {
    const wrong = Object.keys(want).filter((k) => models?.[kind]?.[k] !== want[k]);
    if (wrong.length) warn(`Models, ${kind}: check ${wrong.map((k) => `${k} = ${want[k]}`).join(", ")}`);
  }
  const credential = (await api("GET", "/credentials/")).find((c) => c.name === settings.credential_name);
  if (!credential) {
    const msg = `Credential "${settings.credential_name}" (Bearer token) is missing. Add it on the Tools page first.`;
    if (apply) throw new Error(msg);
    warn(msg);
  }

  // Tools
  const live = await api("GET", "/tools/?status=active");
  const idMap = new Map();
  for (const { tool_uuid, ...tool } of tools) {
    let found = live.find((t) => t.name === tool.name);
    if (!found) {
      plan(`create tool "${tool.name}"`);
      if (apply) {
        const definition = structuredClone(tool.definition);
        definition.config.credential_uuid = credential.uuid;
        found = await api("POST", "/tools/", { ...tool, definition });
      }
    } else {
      const { credential_uuid, ...config } = found.definition.config;
      if (!isDeepStrictEqual(config, tool.definition.config) || found.description !== tool.description) warn(`Tool "${tool.name}" exists but differs from the backup; left as it is.`);
      else if (credential && credential_uuid !== credential.uuid) warn(`Tool "${tool.name}" does not use the credential "${settings.credential_name}".`);
      else log(`ok tool "${tool.name}"`);
    }
    idMap.set(tool_uuid, found?.tool_uuid ?? tool_uuid);
  }

  // Workflow
  const definition = remapTools(workflow.workflow_definition, idMap);
  const existing = (await api("GET", "/workflow/fetch")).filter((w) => w.name === workflow.name && w.status !== "archived");
  if (existing.length > 1) throw new Error(`There are ${existing.length} workflows named "${workflow.name}". Archive the extra ones first.`);
  let current = existing[0] && (await api("GET", `/workflow/fetch/${existing[0].id}`));
  if (!current) {
    plan(`create and publish workflow "${workflow.name}"`);
    if (apply) {
      const { id } = await api("POST", "/workflow/create/definition", { name: workflow.name, workflow_definition: definition });
      current = await api("GET", `/workflow/fetch/${id}`);
    }
  } else if (!isDeepStrictEqual(essence(current.workflow_definition), essence(definition))) {
    warn(`Workflow "${workflow.name}" (ID ${current.id}) exists but differs from the backup; left as it is.`);
  } else {
    log(`ok workflow "${workflow.name}" (ID ${current.id})`);
    if (current.version_status === "draft") plan(`publish workflow "${workflow.name}"`);
  }
  const same = current && isDeepStrictEqual(essence(current.workflow_definition), essence(definition));
  if (apply && current?.version_status === "draft" && same) {
    const check = await api("POST", `/workflow/${current.id}/validate`);
    if (!check.is_valid) throw new Error(`Workflow is not valid, not published: ${JSON.stringify(check.errors)}`);
    await api("POST", `/workflow/${current.id}/publish`);
    log(`ok workflow published (ID ${current.id})`);
  } else if (apply && current && !same && !existing.length) {
    throw new Error("The created workflow does not match the backup; not published.");
  }

  // Number routing
  const { configurations } = await api("GET", "/organizations/telephony-configs");
  const phone = configurations.find((c) => c.name === settings.telephony_config_name) ?? configurations.find((c) => c.provider === "twilio");
  if (current && !same) {
    warn("Number routing skipped because the workflow differs from the backup.");
  } else if (!phone) {
    warn(`No Twilio configuration. Add "${settings.telephony_config_name}" on the Telephony page, then run this again.`);
  } else {
    const path = `/organizations/telephony-configs/${phone.id}/phone-numbers`;
    const number = (await api("GET", path)).phone_numbers.find((n) => n.address_normalized === settings.phone_number.address || n.address === settings.phone_number.address);
    if (number && current && number.inbound_workflow_id === current.id) log("ok number answers with the workflow");
    else if (number?.inbound_workflow_id) warn(`The number is routed to another workflow (ID ${number.inbound_workflow_id}); left as it is.`);
    else {
      plan(`route ${settings.phone_number.address} to "${workflow.name}"`);
      if (apply) {
        const saved = number
          ? await api("PUT", `${path}/${number.id}`, { inbound_workflow_id: current.id })
          : await api("POST", path, { ...settings.phone_number, inbound_workflow_id: current.id });
        if (saved.provider_sync) log(`   Twilio sync: ${JSON.stringify(saved.provider_sync)}`);
      }
    }
  }

  log(apply ? `Done: ${todo.length} change(s), ${warnings.length} warning(s).` : `Nothing was changed. To do: ${todo.length}, warnings: ${warnings.length}.`);
  return { todo, warnings, workflowId: current?.id };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  restore({ baseUrl: process.env.AI_CALLER_URL || undefined, apiKey: process.env.AI_CALLER_API_KEY, apply: process.argv.includes("--apply") })
    .catch((err) => { console.error(`Stopped: ${err.message}`); process.exitCode = 1; });
}
