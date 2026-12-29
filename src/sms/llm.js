// OpenAI-compatible chat completions (usectl's ai addon).
export function createLlm(cfg, { fetchImpl = fetch } = {}) {
  return async function chat({ messages, tools, maxTokens = 400 }) {
    const res = await fetchImpl(`${cfg.aiBaseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.aiApiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: cfg.aiModel,
        messages,
        temperature: 0.2,
        max_tokens: maxTokens,
        ...(tools?.length && { tools }),
      }),
      signal: AbortSignal.timeout(45_000),
    });
    const body = await res.json().catch(() => ({}));
    const m = body.choices?.[0]?.message;
    if (!res.ok || !m) throw new Error(`LLM failed: HTTP ${res.status}`);
    return {
      // qwen3 can put its reasoning in the text; an unclosed block is cut too.
      text: String(m.content ?? "").replace(/<think>[\s\S]*?(<\/think>|$)/g, "").trim(),
      toolCalls: m.tool_calls ?? [],
    };
  };
}
