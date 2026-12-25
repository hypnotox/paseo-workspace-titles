import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createCliAgentRenamer } from "../server/agent-rename.js";

const tempDirs: string[] = [];

function makeTempScript(body: string): { dir: string; script: string } {
  const dir = mkdtempSync(join(tmpdir(), "workspace-titles-cli-"));
  tempDirs.push(dir);
  const script = join(dir, "fake-paseo");
  writeFileSync(script, `#!/usr/bin/env node\n${body}\n`, "utf8");
  chmodSync(script, 0o755);
  return { dir, script };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("createCliAgentRenamer", () => {
  it("invokes PASEO_CLI with --name=<title>, forwards --home, and strips PASEO_HOST and PASEO_PASSWORD", async () => {
    const { dir, script } = makeTempScript(`
      import { writeFileSync } from "node:fs";
      writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({
        argv: process.argv.slice(2),
        host: process.env.PASEO_HOST ?? null,
        password: process.env.PASEO_PASSWORD ?? null,
        home: process.env.PASEO_HOME ?? null,
      }));
    `);
    const capture = join(dir, "capture.json");
    const rename = createCliAgentRenamer({
      env: {
        ...process.env,
        PASEO_CLI: script,
        PASEO_HOME: "/tmp/custom-paseo-home",
        PASEO_HOST: "wss://remote.example:9443",
        PASEO_PASSWORD: "secret",
        CAPTURE_FILE: capture,
      },
    });

    await rename("agt_123", "--leading-dash title");

    const recorded = JSON.parse(readFileSync(capture, "utf8")) as {
      argv: string[];
      host: string | null;
      password: string | null;
      home: string | null;
    };
    expect(recorded.argv).toEqual([
      "agent",
      "update",
      "agt_123",
      "--name=--leading-dash title",
      "--home",
      "/tmp/custom-paseo-home",
    ]);
    expect(recorded.host).toBeNull();
    expect(recorded.password).toBeNull();
    expect(recorded.home).toBe("/tmp/custom-paseo-home");
  });

  it("reports a clear ENOENT error when the CLI binary cannot be found", async () => {
    const rename = createCliAgentRenamer({
      env: {
        ...process.env,
        PASEO_CLI: "/nonexistent/path/to/paseo-missing-bin",
      },
    });

    let caught: unknown;
    try {
      await rename("agt_123", "#1 - Topic");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/not found on daemon PATH|PASEO_CLI/);
    expect((caught as Error).cause).toBeDefined();
  });

  it("reports a clear timeout error when the CLI process hangs", async () => {
    const { script } = makeTempScript("setTimeout(() => {}, 10_000);");
    const rename = createCliAgentRenamer({
      env: { ...process.env, PASEO_CLI: script },
      timeoutMs: 80,
    });

    await expect(rename("agt_123", "#1 - Topic")).rejects.toThrow(/timed out/i);
  });

  it("surfaces CLI stderr on non-zero exit", async () => {
    const { script } = makeTempScript('console.error("agent not found"); process.exit(1);');
    const rename = createCliAgentRenamer({
      env: { ...process.env, PASEO_CLI: script },
    });

    await expect(rename("agt_123", "#1 - Topic")).rejects.toThrow(/agent not found/);
  });
});
