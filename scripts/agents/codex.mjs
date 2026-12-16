import { writeFile } from "node:fs/promises";
import { join } from "node:path";

// The CLI has its own login volume. Do not load the user's settings, plugins or shell.
const SETTINGS = [
  'forced_login_method="chatgpt"', 'approval_policy="never"', 'history.persistence="none"',
  'web_search="disabled"', 'shell_environment_policy.inherit="none"', "include_environment_context=false",
  ...["shell_tool", "unified_exec", "code_mode", "js_repl", "multi_agent", "apps", "plugins",
    "hooks", "view_image", "image_generation", "browser_use", "computer_use"].map(name => `features.${name}=false`),
];

// Codex exec reports terminal failures as messages. Do not pass through any CLI
// diagnostics or use model-generated review text to decide whether to fail over.
function failure(message) {
  if (/\b(?:401|403)\b|unauthorized|forbidden|authenticat|not logged in|codex login|permission denied/i.test(message)) return "config";
  if (/refusal|model (?:declined|refused)|content[_ ]filter|safety policy|policy violation/i.test(message)) return "refused";
  if (/max_output_tokens|output token limit|response truncated/i.test(message)) return "truncated";
  if (/\b429\b|too many requests|rate[_ ]limit|usage[_ ]limit/i.test(message)) return "rate_limit";
  if (/\b(?:408|5\d\d)\b|overloaded|timed out|temporarily unavailable|stream disconnected|connection (?:reset|refused)|error sending request/i.test(message)) {
    return "unavailable";
  }
  return "config";
}

function parseTurn({ code, stdout, stderr }) {
  let text, usage, diagnostic;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      throw new Error("invalid_output");
    }
    if (event?.type === "turn.failed") throw new Error(failure(event.error?.message));
    if (event?.type === "error") diagnostic = event.message;
    if (event?.type === "turn.completed") usage = event.usage;
    if (event?.item) {
      const { item } = event;
      if (!["agent_message", "reasoning", "error"].includes(item.type)) throw new Error("config");
      // Commentary and partial messages must never be published as a review.
      if (event.type === "item.completed" && item.type === "agent_message" && item.phase !== "commentary") {
        text = item.text;
      }
    }
  }
  if (code !== 0 || (!usage && diagnostic)) throw new Error(failure(diagnostic ?? stderr));
  if (typeof text !== "string" || !text.trim() || !Number.isSafeInteger(usage?.input_tokens) ||
      !Number.isSafeInteger(usage.output_tokens) || usage.input_tokens < 0 || usage.output_tokens < 0) {
    throw new Error("invalid_output");
  }
  return { text, usage: { input: usage.input_tokens, output: usage.output_tokens } };
}

export async function generate({ model, effort, system, prompt, schema, maxOutputTokens }, { cwd, run }) {
  const effectiveEffort = effort === "max" ? "xhigh" : effort;
  if (!["low", "medium", "high", "xhigh"].includes(effectiveEffort) || !model || model.startsWith("-")) {
    throw new Error("config");
  }
  const path = join(cwd, "schema.json");
  await writeFile(path, JSON.stringify(schema), { flag: "wx", mode: 0o600 });
  const args = [
    "exec", "--json", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config",
    "--strict-config", "--sandbox", "read-only", "--output-schema", path,
    ...SETTINGS.flatMap(value => ["-c", value]),
    "-c", `model_reasoning_effort="${effectiveEffort}"`,
    ...(model === "default" ? [] : ["--model", model]), "-",
  ];
  // This CLI reports usage only after a turn. Its JSONL does not identify the resolved model.
  const input = `${system}\n\nUse only the supplied text. Do not call tools. Return only the requested JSON within ${maxOutputTokens} output tokens.\n\n${prompt}`;
  const result = parseTurn(await run(args, input));
  if (result.usage.output > maxOutputTokens) throw new Error("truncated");
  return { ...result, model, effectiveEffort };
}
