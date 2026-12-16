import assert from "node:assert/strict";
import { once } from "node:events";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentServer } from "./server.mjs";

const body = { system: "test", prompt: "untrusted", schema: {}, maxOutputTokens: 100, effort: "low", model: "default" };

async function fixture(t, provider, generate) {
  const dir = await mkdtemp(join(tmpdir(), "agent-"));
  const socketPath = join(dir, "test.sock");
  const server = agentServer(provider, generate);
  const previous = { ...process.env };
  process.env.PATH = dir + ":" + previous.PATH;
  process.env.GITLAB_TOKEN = process.env.CURSOR_API_KEY = process.env.OPENAI_API_KEY = "unrelated";
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "dummy";
  t.after(async () => {
    process.env = previous;
    server.close();
    server.closeAllConnections();
    await rm(dir, { recursive: true, force: true });
  });
  server.listen(socketPath);
  await once(server, "listening");
  return {
    dir,
    send(data, signal) {
      return new Promise((resolve, reject) => {
        const req = request({ method: "POST", path: "/generate", socketPath, signal }, async res => {
          let text = "";
          for await (const chunk of res) text += chunk;
          resolve(JSON.parse(text));
        });
        req.on("error", reject);
        req.end(JSON.stringify(data));
      });
    },
  };
}

for (const provider of ["codex", "claude-code"]) {
  test(provider + " runs with an isolated directory and only its own credentials", async t => {
    const { dir, send } = await fixture(t, provider, async ({ prompt }, { run }) => {
      const { code, stdout } = await run([], prompt);
      if (code !== 0) throw new Error("config");
      return JSON.parse(stdout);
    });
    await writeFile(join(dir, provider === "codex" ? "codex" : "claude"), `#!${process.execPath}
const env = process.env;
console.log(JSON.stringify({
  home: env.HOME, cwd: process.cwd(), stdin: require("node:fs").readFileSync(0,"utf8"),
  codex: env.CODEX_HOME, claude: env.CLAUDE_CODE_OAUTH_TOKEN, gitlab: env.GITLAB_TOKEN,
  cursor: env.CURSOR_API_KEY, openai: env.OPENAI_API_KEY, retry: env.CLAUDE_CODE_MAX_RETRIES
}));
`, { mode: 0o700 });
    const result = await send(body);
    assert.deepEqual(result, {
      home: result.cwd, cwd: result.cwd, stdin: "untrusted",
      ...(provider === "codex" ? { codex: "/home/node/.codex" } : { claude: "dummy", retry: "0" }),
    });
    assert.notEqual(result.cwd, process.cwd());
  });
}

test("rejects option injection and never echoes raw errors", async t => {
  const { send } = await fixture(t, "codex", async () => { throw new Error("private diagnostic"); });
  assert.deepEqual(await send({ ...body, model: "--config" }), { error: "config" });
  assert.deepEqual(await send(body), { error: "invalid_output" });
});

test("client cancellation stops a stalled child and cleans its workspace", { timeout: 5000 }, async t => {
  const started = Promise.withResolvers();
  const { dir, send } = await fixture(t, "codex", async (_, { run, cwd }) => {
    const pending = run([], "");
    started.resolve(cwd);
    return pending;
  });
  await writeFile(join(dir, "codex"), `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`, { mode: 0o700 });
  const controller = new AbortController();
  const reply = send(body, controller.signal);
  const cwd = await started.promise;
  controller.abort();
  await assert.rejects(reply, { name: "AbortError" });
  for (let i = 0; i < 100; i++) {
    if (!await access(cwd).then(() => true, () => false)) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail("The CLI workspace was not cleaned after disconnect");
});
