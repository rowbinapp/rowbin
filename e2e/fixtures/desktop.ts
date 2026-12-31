import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { test as base, expect, type Page } from "@playwright/test";
import {
  analyzePageAccessibility,
  formatAccessibilityViolations,
  getBlockingAccessibilityViolations,
} from "../utils/accessibility";

export async function expectDesktopAccessibility(page: Page) {
  const report = await analyzePageAccessibility(page);
  expect(formatAccessibilityViolations(getBlockingAccessibilityViolations(report))).toEqual([]);
}

const cli = resolve("./target/debug/rowbin");
const testBase = realpathSync("/tmp");
type Message = Record<string, unknown>;

// The production Tauri bridge frames the same requests for the same Rust broker.
// Only native dialogs and transport are substituted in browser tests.
function request<T>(path: string, body: Message): Promise<T> {
  return new Promise((done, fail) => {
    const socket = createConnection({ path });
    const data = Buffer.from(JSON.stringify({ v: 10, body }));
    const header = Buffer.alloc(4);
    header.writeUInt32BE(data.length);
    let buf = Buffer.alloc(0);
    socket.setTimeout(25000, () => socket.destroy(Error("Service timed out")));
    socket.once("error", fail);
    socket.on("connect", () => socket.write(Buffer.concat([header, data])));
    socket.on("data", (bytes) => {
      buf = Buffer.concat([buf, Buffer.from(bytes)]);
      if (buf.length < 4 || buf.length < 4 + buf.readUInt32BE()) return;
      const res = JSON.parse(buf.subarray(4).toString());
      socket.end();
      if (res.error) fail(new Error(res.error));
      else done(res.result);
    });
  });
}

class Desktop {
  readonly cli = cli;
  home = mkdtempSync(join(testBase, "rowbin-ui-"));
  socket = join(this.home, "workspace-v10.sock");
  env: NodeJS.ProcessEnv = { ...process.env, ROWBIN_HOME: this.home };
  paths: string[] = [];
  saveTo = "";
  traineddataPath: string | null = null;
  errors: string[] = [];
  constructor(public page: Page) {}
  run = (...args: string[]) =>
    JSON.parse(
      execFileSync(cli, ["--json", ...args], { env: this.env, encoding: "utf8", timeout: 15000 }),
    );
  rpc = <T = unknown>(body: Message) => request<T>(this.socket, body);
  file(name: string, content?: string) {
    const path = join(this.home, name);
    if (content === undefined) this.run("new", path);
    else writeFileSync(path, content);
    return path;
  }
  read(path: string) {
    return readFileSync(path, "utf8");
  }
  async open(...paths: string[]) {
    this.paths = paths;
    await this.page
      .getByLabel("File explorer")
      .getByRole("button", { name: "Open file", exact: true })
      .click();
    await expect(this.page.locator(".file-tab.active")).toContainText(
      paths.at(-1)?.split("/").at(-1) ?? "",
    );
    if (/\.(xlsx|docx)$/i.test(paths.at(-1) ?? "")) {
      const frame = this.page.locator(".file-view.current .office-frame");
      await expect(frame).toHaveAttribute("aria-busy", "false");
      await expect(frame).not.toHaveAttribute("inert", "");
    }
  }
  async save(local = false) {
    await this.page.getByRole("button", { name: "Save", exact: true }).first().click();
    await expect(this.page.locator(".status-bar .spinner")).toHaveCount(0);
    await expect(this.page.locator(".status-item")).toHaveText(local ? "Saved locally" : "Saved");
    await expect(this.page.locator(".toast")).toContainText("Saved");
  }
  async init(firstRun: boolean) {
    const page = this.page;
    page.on("pageerror", (error) => this.errors.push(String(error)));
    page.on("requestfailed", (req) => {
      if (!/cancelled|ERR_ABORTED/i.test(req.failure()?.errorText ?? ""))
        this.errors.push(`${req.url()} ${req.failure()?.errorText}`);
    });
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (
        ["127.0.0.1", "localhost"].includes(url.hostname) ||
        ["blob:", "data:"].includes(url.protocol)
      )
        return route.continue();
      return route.abort();
    });
    await page.exposeFunction("rowbinTest", (message: Message) => {
      if (message.op === "chooseFiles") return this.paths;
      if (message.op === "chooseFolder") return this.home;
      if (message.op === "chooseTraineddata") return this.traineddataPath;
      if (message.op === "destination")
        return this.saveTo || join(this.home, String(message.suggested));
      return this.rpc(message);
    });
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Files", exact: true })).toBeVisible();
    if (firstRun) {
      await page.getByRole("button", { name: "Setup guide", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Welcome to Rowbin" })).toBeVisible();
    }
  }
}
export const test = base.extend<{
  desktop: Desktop;
  firstRun: boolean;
  isolatedAgents: boolean;
  restoreTabs: boolean;
}>({
  firstRun: [false, { option: true }],
  isolatedAgents: [false, { option: true }],
  restoreTabs: [false, { option: true }],
  desktop: async ({ page, firstRun, isolatedAgents, restoreTabs }, use, info) => {
    // Most cases deliberately reload onto Home. Exercise normal persistence
    // and only clear the saved tab list before the next page load.
    if (!restoreTabs) await page.addInitScript(() => localStorage.removeItem("rowbinSession"));
    const workspace = new Desktop(page);
    if (isolatedAgents)
      workspace.env = {
        HOME: workspace.home,
        ROWBIN_HOME: workspace.home,
        TMPDIR: workspace.home,
        PATH: "/usr/bin:/bin",
      };
    const proc = spawn(cli, ["service"], {
      env: workspace.env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let log = "";
    proc.stderr.on("data", (s) => {
      log += s.toString();
    });
    try {
      await expect.poll(() => existsSync(workspace.socket)).toBeTruthy();
      await workspace.init(firstRun);
      await use(workspace);
      if (info.status === "passed") expect(workspace.errors).toEqual([]);
    } finally {
      if (workspace.errors.length || log)
        await info.attach("runtime", {
          body: [...workspace.errors, log].join("\n"),
          contentType: "text/plain",
        });
      if (!page.isClosed()) await page.close();
      if (proc.exitCode === null)
        await new Promise<void>((done) => {
          proc.once("close", () => done());
          proc.kill("SIGTERM");
        });
      rmSync(workspace.home, { recursive: true, force: true });
    }
  },
});
export { expect };
