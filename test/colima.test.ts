import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

function localLauncher(loggedIn = false) {
  const dir = mkdtempSync(join(tmpdir(), "mac-setup-"));
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(join(dir, "scripts"));
  for (const name of ["colima.sh", "configure-colima.sh"]) copyFileSync("scripts/" + name, join(dir, "scripts", name));
  writeFileSync(join(dir, "scripts/smoke-storage.sh"), "exit 0\n");
  writeFileSync(join(dir, "scripts/check-poll.mjs"), "");
  const record = join(dir, "calls");
  for (const tool of ["docker", "colima", "curl"]) {
    writeFileSync(join(dir, tool), `#!/bin/sh
printf '%s %s %s\\n' "${tool}" "$DOCKER_CONTEXT" "$*" >> "$RECORD"
case "$*" in
  "context inspect "*) echo "unix:///Users/test/.colima/default/docker.sock" ;;
  *"codex codex login status") exit ${loggedIn ? 0 : 1} ;;
esac
exit 0
`, { mode: 0o700 });
  }
  return (action: string, input = "") => {
    const output = execFileSync("bash", ["scripts/colima.sh", action], {
      cwd: dir, encoding: "utf8", input, env: { RECORD: record, PATH: dir + ":" + process.env.PATH },
    });
    const calls = readFileSync(record, "utf8");
    expect(output + calls).not.toContain("private-");
    return calls;
  };
}

it("runs the official ChatGPT device flow before startup and builds the selected services", () => {
  const run = localLauncher();
  const calls = run("up", "https://gitlab.invalid\n7\nprivate-gitlab\nprivate-claude\nprivate-cursor\n");
  expect(calls).toContain("docker colima buildx build --builder colima");
  expect(calls).toContain("compose.codex.yml -f compose.claude-code.yml");
  expect(calls).toMatch(/codex codex login --device-auth[^]*up -d --no-build --wait/);
  expect(calls).not.toContain("context use");
});

it("reuses an active ChatGPT login and leaves skipped backups out", () => {
  const calls = localLauncher(true)("up", "https://gitlab.invalid\n7\nprivate-gitlab\n\n\n");
  expect(calls).toContain("codex codex login status");
  expect(calls).not.toContain("--device-auth");
  expect(calls).not.toContain("claude-code");
});

it("can generate a setup token without mounting the GitLab configuration", () => {
  const calls = localLauncher()("claude-token");
  expect(calls).toContain("docker colima run --rm -it review-bot-claude-code:local claude setup-token");
  expect(calls).not.toContain("--env-file");
});
