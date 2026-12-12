import type { ServerResponse } from "node:http";
import { createProvider, type AiClients, type ProviderSpec } from "../src/ai/index.js";

/** The same provider for every task, with SDK retries off so tests fail fast. */
export function aiFor(spec: Omit<ProviderSpec, "maxRetries">): AiClients {
  const p = createProvider({ ...spec, maxRetries: 0 });
  return { review: p, e2e: p, changelog: p };
}

/**
 * Sends a `chat.completion` object the way an OpenAI-compatible server would for this request:
 * as server-sent chunks when it asked to stream (content split in two, usage last if asked for),
 * otherwise as plain JSON.
 */
export function writeChatCompletion(res: ServerResponse, request: any, completion: any): void {
  if (!request?.stream) {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(completion));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const base = { id: completion.id, object: "chat.completion.chunk", created: completion.created, model: completion.model };
  const send = (chunk: object) => res.write(`data: ${JSON.stringify({ ...base, ...chunk })}\n\n`);
  for (const c of completion.choices) {
    const content: string | null = c.message.content;
    const half = Math.ceil((content ?? "").length / 2);
    const first = { role: "assistant", content: content === null ? null : content.slice(0, half), ...(c.message.refusal ? { refusal: c.message.refusal } : {}) };
    send({ choices: [{ index: c.index, delta: first, finish_reason: null }] });
    if (content && content.length > half) send({ choices: [{ index: c.index, delta: { content: content.slice(half) }, finish_reason: null }] });
    send({ choices: [{ index: c.index, delta: {}, finish_reason: c.finish_reason }] });
  }
  if (request.stream_options?.include_usage && completion.usage) send({ choices: [], usage: completion.usage });
  res.end("data: [DONE]\n\n");
}
