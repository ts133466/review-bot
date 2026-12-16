import { writeFile } from "node:fs/promises";
import { join } from "node:path";

// Claude Code can exit with subtype "success" and is_error=true on an API
// failure. Only use CLI metadata to route errors, never the model's answer.
function checkResult(result, code) {
  if (result?.type !== "result") throw new Error("invalid_output");
  if (result.stop_reason === "refusal" || result.safety_stops > 0) throw new Error("refused");
  if (["max_tokens", "model_context_window_exceeded"].includes(result.stop_reason)) throw new Error("truncated");
  if (result.api_error_status === 429) throw new Error("rate_limit");
  if (result.api_error_status === 408 || (result.api_error_status >= 500 && result.api_error_status < 600)) {
    throw new Error("unavailable");
  }
  if (result.subtype === "error_max_structured_output_retries") throw new Error("invalid_output");
  if (result.api_error_status >= 400 || result.is_error || result.terminal_reason === "api_error" || code !== 0) {
    throw new Error("config");
  }
  if (result.subtype !== "success" || result.is_error !== false || result.permission_denials?.length) {
    throw new Error("invalid_output");
  }
}

export async function generate({ model, effort, system, prompt, schema, maxOutputTokens }, { cwd, run }) {
  if (!model || model.startsWith("-") || !["low", "medium", "high", "xhigh", "max"].includes(effort)) {
    throw new Error("config");
  }
  // Keep both prompts off the process command line. --bare would also disable OAuth.
  const path = join(cwd, "instructions.txt");
  await writeFile(path, system, { flag: "wx", mode: 0o600 });
  const { code, stdout } = await run([
    "--print", "--restricted", "--safe-mode", "--tools=", "--strict-mcp-config", "--setting-sources=",
    "--permission-mode", "dontAsk", "--permission-prompts", "none", "--disable-slash-commands",
    "--no-session-persistence", "--output-format", "json", "--model", model, "--effort", effort,
    // Claude's internal StructuredOutput response completes on the second turn.
    "--max-turns", "2", "--json-schema", JSON.stringify(schema), "--system-prompt-file", path,
  ], prompt);

  let result;
  try {
    result = JSON.parse(stdout);
  } catch {
    throw new Error(code === 0 ? "invalid_output" : "config");
  }
  checkResult(result, code);
  const { structured_output: answer, usage, modelUsage } = result;
  if (!answer || typeof answer !== "object" || Array.isArray(answer) ||
      !Number.isSafeInteger(usage?.input_tokens) || usage.input_tokens < 0 ||
      !Number.isSafeInteger(usage?.output_tokens) || usage.output_tokens < 0) throw new Error("invalid_output");
  if (usage.output_tokens > maxOutputTokens) throw new Error("truncated");
  const models = Object.keys(modelUsage ?? {});
  return {
    text: JSON.stringify(answer),
    model: models.length === 1 ? models[0] : model,
    effectiveEffort: effort,
    usage: { input: usage.input_tokens, output: usage.output_tokens },
  };
}
