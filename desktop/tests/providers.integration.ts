import { expect, test } from "bun:test";
import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { verifyToolFlow } from "./fixtures/tool-flow";
import { workspace } from "./service";

for (const name of ["claude", "codex", "opencode"]) {
  test(`${name} account auth, model selection, event and answer protocol`, async () => {
    await using w = await workspace();
    const script = readFileSync(join(import.meta.dir, "fixtures/provider.ts"), "utf8");
    const path = w.file(`${name}.ts`, `#!${process.execPath}\n${script}`);
    w.file("tool-flow.ts", readFileSync(join(import.meta.dir, "fixtures/tool-flow.ts"), "utf8"));
    chmodSync(path, 0o700);
    const note = w.file("input.md", "sample row");
    await w.run("providers", "set", name, "--command", path, "--model", "unit");
    expect((await w.run("providers", "check", name)).connected).toBe(true);
    if (name !== "claude") expect(await w.run("providers", "models", name)).toEqual(["unit"]);
    const response = await w.run("ask", "Test prompt", "--provider", name, "--file", note);
    expect(response.result.answer).toBe(`Received from ${name}.`);
    const job = await w.run("job", response.id);
    expect(job.events.some((e: { type: string }) => e.type === "delta")).toBe(true);
    expect(job.request.provider).toBe(name);
    await verifyToolFlow(w, name);
  }, 30000);
}

test("only loopback may use HTTP and URLs must not include credentials", async () => {
  await using w = await workspace();
  for (const url of [
    "http://example.com",
    "https://user@example.com/v1",
    "https://example.com/?token=sample",
  ]) {
    const value = await w.exec(["--json", "providers", "set", "custom", "--url", url]);
    expect(value.code).toBe(1);
    expect(() => JSON.parse(value.output)).not.toThrow();
  }
});

// No prompt is sent unless both variables are explicitly supplied.
const opted = process.env.ROWBIN_LIVE_TEST === "1" && !!process.env.ROWBIN_LIVE_PROVIDER;
test.skipIf(!opted)(
  "opt-in live provider bridge",
  async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { cli } = await import("./service");
    const dir = mkdtempSync(join(tmpdir(), "rowbin-contract-"));
    const file = join(dir, "sample.csv");
    writeFileSync(file, "item,count\napples,6\npears,5\n");
    try {
      const args = [
        "--json",
        "ask",
        "What is the numeric total count?",
        "--provider",
        process.env.ROWBIN_LIVE_PROVIDER || "",
        "--file",
        file,
      ];
      if (process.env.ROWBIN_LIVE_MODEL) args.push("--model", process.env.ROWBIN_LIVE_MODEL);
      const proc = Bun.spawn([cli, ...args], { stdout: "pipe" });
      const data = JSON.parse(await new Response(proc.stdout).text());
      expect(await proc.exited).toBe(0);
      expect(data.result.answer).toContain("11");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  240000,
);
