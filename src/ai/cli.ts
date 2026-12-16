import { request } from "node:http";
import { z } from "zod";
import { extractJson, toStrictJsonSchema } from "./schema.js";
import { AiError, EFFORTS, type AiProvider, type StructuredRequest, type StructuredResult } from "./types.js";

const Result = z.object({
  text: z.string(),
  model: z.string().min(1),
  effectiveEffort: z.enum(EFFORTS).nullable(),
  usage: z.object({ input: z.number().nonnegative(), output: z.number().nonnegative() }),
});
const Failure = z.object({ error: z.enum(["config", "unavailable", "rate_limit", "refused", "truncated", "invalid_output"]) });

/** Each subscription CLI owns its login. The bot can only submit text over its private socket. */
export class CliProvider implements AiProvider {
  constructor(
    readonly provider: "codex" | "claude-code",
    readonly model: string,
    private socketPath = `/run/providers/${provider}/agent.sock`,
  ) {}

  async generate<T>(req: StructuredRequest<T>): Promise<StructuredResult<T>> {
    const signal = req.signal ?? AbortSignal.timeout(120_000);
    signal.throwIfAborted();
    const payload = JSON.stringify({
      model: this.model, system: req.system, prompt: req.prompt, effort: req.effort,
      schema: toStrictJsonSchema(req.schema), maxOutputTokens: req.maxOutputTokens ?? 8192,
    });
    if (Buffer.byteLength(payload) > 8 * 1024 * 1024) throw new AiError("CLI request too large", "truncated", false);
    req.beforeRequest?.();
    let raw: string;
    try {
      raw = await new Promise<string>((resolve, reject) => {
        const client = request({
          socketPath: this.socketPath, agent: false, path: "/generate", method: "POST", signal,
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
        }, res => {
          const chunks: Buffer[] = [];
          let bytes = 0;
          res.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > 4 * 1024 * 1024) {
              reject(new AiError("CLI reply too large", "truncated", false));
              res.destroy();
            } else chunks.push(chunk);
          });
          res.on("error", reject);
          res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        });
        client.on("error", reject);
        client.end(payload);
      });
    } catch (err) {
      signal.throwIfAborted();
      if (err instanceof AiError) throw err;
      throw new AiError("CLI service unavailable", "api", true, 503);
    }
    signal.throwIfAborted();
    try {
      const reply: unknown = JSON.parse(raw);
      const failure = Failure.safeParse(reply);
      if (failure.success) {
        const { error } = failure.data;
        if (error === "unavailable" || error === "rate_limit") {
          throw new AiError("CLI service unavailable", "api", true, error === "rate_limit" ? 429 : 503);
        }
        throw new AiError("CLI review failed", error, false);
      }
      const { text, ...info } = Result.parse(reply);
      return { ...info, data: req.schema.parse(extractJson(text)) };
    } catch (err) {
      if (err instanceof AiError) throw err;
      throw new AiError("Invalid CLI review result", "invalid_output", false);
    }
  }
}
