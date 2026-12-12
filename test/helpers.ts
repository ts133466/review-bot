import { createProvider, type AiClients, type ProviderSpec } from "../src/ai/index.js";

/** The same provider for every task, with SDK retries off so tests fail fast. */
export function aiFor(spec: Omit<ProviderSpec, "maxRetries">): AiClients {
  const p = createProvider({ ...spec, maxRetries: 0 });
  return { review: p, e2e: p, changelog: p };
}
