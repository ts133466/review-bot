import { z } from "zod";

type Json = Record<string, unknown>;

/**
 * A zod schema as plain JSON Schema that strict structured-output modes accept:
 * every object closed (`additionalProperties: false`) with all properties required
 * (optional values are modelled as nullable), no `$schema`, and no meaningless
 * integer bounds that some providers reject.
 */
export function toStrictJsonSchema(schema: z.ZodType): Json {
  const raw = z.toJSONSchema(schema) as Json;
  delete raw.$schema;
  return tighten(raw);
}

function tighten(node: unknown): Json {
  if (Array.isArray(node)) return node.map(tighten) as unknown as Json;
  if (!node || typeof node !== "object") return node as Json;
  const out: Json = {};
  for (const [k, v] of Object.entries(node as Json)) {
    if ((k === "minimum" || k === "maximum") && typeof v === "number" && Math.abs(v) >= Number.MAX_SAFE_INTEGER) continue;
    out[k] = typeof v === "object" && v !== null ? tighten(v) : v;
  }
  if (out.type === "object" && out.properties && typeof out.properties === "object") {
    out.additionalProperties = false;
    out.required = Object.keys(out.properties as Json);
  }
  return out;
}

/** Finds the JSON object in a model's reply, tolerating ```json fences and text around it. */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(candidate.slice(start, end + 1));
    throw new SyntaxError("no JSON object in the reply");
  }
}

/** The instruction used when a provider can't enforce a schema itself. */
export function schemaInstruction(jsonSchema: Json): string {
  return `\n\nReply with only a JSON object, no other text, that matches this JSON Schema:\n${JSON.stringify(jsonSchema)}`;
}

export function describeZodError(e: z.ZodError): string {
  return e.issues
    .slice(0, 10)
    .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
    .join("; ");
}
