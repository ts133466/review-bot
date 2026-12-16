// The sidecar has one provider, no project checkout, and no network listener.
import { spawn } from "node:child_process";
import { mkdtemp, rm, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const knownErrors = new Set(["config", "refused", "truncated", "invalid_output", "rate_limit", "unavailable"]);
const models = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;

function environment(provider, cwd, maxTokens) {
  const env = { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, LANG: "C.UTF-8" };
  if (provider === "codex") {
    env.CODEX_HOME = "/home/node/.codex";
  } else {
    if (!process.env.CLAUDE_CODE_OAUTH_TOKEN) throw new Error("config");
    env.CLAUDE_CODE_OAUTH_TOKEN = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(maxTokens);
    env.CLAUDE_CODE_MAX_RETRIES = "0";
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    env.DISABLE_AUTOUPDATER = "1";
  }
  return env;
}

// Never expose raw stdout, stderr, prompts or provider errors in logs or HTTP errors.
function invoke(executable, cwd, env, signal, args, input) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(executable, args, { cwd, env, detached: true, stdio: "pipe" });
    const stdout = [], stderr = [];
    let bytes = 0;
    let failure;
    const stop = () => {
      // The npm launcher can spawn a native CLI. End the entire process group.
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch (err) { if (err.code !== "ESRCH") child.kill("SIGKILL"); }
      }
    };
    signal.addEventListener("abort", stop, { once: true });
    const collect = chunks => chunk => {
      bytes += chunk.length;
      if (bytes > 4 * 1024 * 1024) {
        failure = "truncated";
        stop();
      } else chunks.push(chunk);
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.on("error", () => { failure = "config"; });
    child.stdin.on("error", () => {}); // An early CLI exit closes the input pipe.
    child.on("close", code => {
      signal.removeEventListener("abort", stop);
      if (signal.aborted) return reject(new Error("unavailable"));
      if (failure) return reject(new Error(failure));
      resolve({ code: code ?? 1, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() });
    });
    child.stdin.end(input);
  });
}

export function agentServer(provider, generate) {
  if (!["codex", "claude-code"].includes(provider)) throw new Error("Unknown CLI");
  const executable = provider === "codex" ? "codex" : "claude";
  return createServer(async (req, res) => {
    const control = new AbortController();
    const timer = setTimeout(() => control.abort(), 3_600_000);
    res.once("close", () => control.abort());
    let cwd;
    try {
      if (req.method !== "POST" || req.url !== "/generate") throw new Error("config");
      const parts = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 8 * 1024 * 1024) throw new Error("truncated");
        parts.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(parts).toString());
      if (typeof body.model !== "string" || !models.test(body.model) ||
          !["low", "medium", "high", "xhigh", "max"].includes(body.effort) ||
          typeof body.prompt !== "string" || typeof body.system !== "string" || !body.schema ||
          !Number.isSafeInteger(body.maxOutputTokens) || body.maxOutputTokens < 1) throw new Error("config");
      cwd = await mkdtemp(join(tmpdir(), "review-"));
      const env = environment(provider, cwd, body.maxOutputTokens);
      const run = (args, input) => invoke(executable, cwd, env, control.signal, args, input);
      const output = await generate(body, { cwd, run });
      res.end(JSON.stringify(output));
    } catch (error) {
      const kind = knownErrors.has(error?.message) ? error.message : "invalid_output";
      res.end(JSON.stringify({ error: kind }));
    } finally {
      clearTimeout(timer);
      if (cwd) await rm(cwd, { recursive: true, force: true, maxRetries: 2 });
    }
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const provider = process.env.PROVIDER;
  const { generate } = provider === "codex" ? await import("./codex.mjs") : await import("./claude-code.mjs");
  const socket = "/run/provider/agent.sock";
  process.umask(0o077);
  await unlink(socket).catch(err => { if (err.code !== "ENOENT") throw err; });
  agentServer(provider, generate).listen(socket);
}
