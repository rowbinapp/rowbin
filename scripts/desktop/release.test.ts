import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkUpgrade,
  compatibility,
  downloadNames,
  labels,
  notes,
  releaseMeta,
  versionFiles,
  wixVersion,
} from "./release";

test("release filenames use the exact version and lowercase names on every platform", () => {
  for (const version of ["0.7.0", "0.8.0-rc.12"]) {
    const names = downloadNames(version);
    const prefix = `rowbin-${version}`;
    expect(names.mac).toEqual({
      dmg: `${prefix}-arm64.dmg`,
      pkg: `${prefix}-arm64.pkg`,
      portable: `${prefix}-arm64-portable.zip`,
      source: `${prefix}-source.tar.gz`,
    });
    expect(names.windows).toEqual({
      setup: `${prefix}-windows-x64-setup.exe`,
      msi: `${prefix}-windows-x64.msi`,
      portable: `${prefix}-windows-x64-portable.zip`,
    });
    expect(names.linux).toEqual({
      appimage: `${prefix}-linux-x64.appimage`,
      deb: `${prefix}-linux-x64.deb`,
    });
  }
  expect(wixVersion("0.8.0-rc.12")).toBe("0.8.0.12");
  expect(wixVersion("0.8.0")).toBe("0.8.0");
  expect(() => downloadNames("0.8.0-rc.invalid")).toThrow();
});

test("release candidates compare with candidates and stable versions skip them", () => {
  const tags = ["v0.7.0", "v0.7.9", "v0.7.10", "v0.8.0-rc.1", "v0.8.0-rc.2", "tip"];
  expect(releaseMeta("v0.8.0", tags)).toEqual({
    version: "0.8.0",
    prerelease: false,
    latest: true,
    previous: "v0.7.10",
  });
  expect(releaseMeta("v0.8.0-rc.2", tags)).toMatchObject({
    latest: false,
    previous: "v0.8.0-rc.1",
    prerelease: true,
  });
  expect(releaseMeta("v0.7.1", tags)).toMatchObject({ latest: false, previous: "v0.7.0" });
  expect(releaseMeta("v0.7.0", [])).toMatchObject({ latest: true, previous: "" });
  for (const invalid of ["0.7.0", "v0.7", "v0.7.00", "v0.7.0-rc.x", "v0.7.0+local"])
    expect(() => releaseMeta(invalid, tags)).toThrow();
});

test("PR titles match the GitHub release categories", () => {
  for (const [type, label] of Object.entries({
    feat: "feature",
    fix: "bug",
    perf: "performance",
    docs: "documentation",
    refactor: "maintenance",
  }))
    expect(labels(`${type}(cli): improve output`)).toEqual([label]);
  expect(labels("feat!: change protocol")).toEqual(["breaking", "feature"]);
  expect(labels("chore(release): bump version")).toEqual(["ignore-for-release"]);
  for (const bad of ["invalid", "feat: ", `fix: ${"x".repeat(67)}`])
    expect(() => labels(bad)).toThrow();
});

test("protocol and schema notices are independent and require a real PR section", () => {
  const current = { protocol: 6, schema: 6 };
  const newer = { schema: 6, protocol: 7 };
  expect(notes("v0.7.0", current)).toContain("Rowbin for Mac");
  expect(notes("v0.7.1", current, current)).not.toContain("Before upgrading");
  expect(notes("v0.8.0", newer, current)).not.toContain("Back up");
  expect(notes("v0.8.0", newer, current)).toContain("protocol 7");
  expect(notes("v0.8.0", { schema: 7, protocol: 6 }, current)).toContain("schema 7");
  for (const body of [
    "",
    "## Upgrade notes\n<!-- hint -->\n## Verification\nOK",
    "## Upgrade notes\nNone",
  ])
    expect(() => checkUpgrade(current, newer, body)).toThrow();
  checkUpgrade(current, newer, "## Upgrade notes\nClose old clients.");
  checkUpgrade(current, current, "");
  expect(compatibility((path) => readFileSync(path, "utf8")).schema).toBeGreaterThan(0);
});

test("0.11.0 highlights the history limit before installation even without a schema change", () => {
  const same = { protocol: 10, schema: 10 };
  const body = notes("v0.11.0", same, same);
  expect(body).toContain("rowbin mcp install claude");
  expect(body).toContain("Save as workflow");
  expect(body.split("## Install")[0]).toContain("rowbin versions limit 30");
  expect(notes("v0.11.1", same, same)).not.toContain("rowbin versions limit 30");
});

test("version updates stay synchronized and refuse partial writes on mismatch", () => {
  const folder = mkdtempSync(join(tmpdir(), "rowbin-versions-"));
  try {
    mkdirSync(join(folder, "src-tauri"));
    for (const path of ["package.json", "src-tauri/tauri.conf.json", "Cargo.toml", "Cargo.lock"])
      copyFileSync(path, join(folder, path));
    expect(versionFiles(folder)).toBe(versionFiles("."));
    const lock = join(folder, "Cargo.lock");
    writeFileSync(lock, readFileSync(lock, "utf8").replace(/\r?\n/g, "\r\n"));
    versionFiles(folder, "2.1.0-rc.3");
    expect(readFileSync(lock, "utf8")).toContain('name = "rowbin"\r\nversion = "2.1.0-rc.3"');
    expect(versionFiles(folder)).toBe("2.1.0-rc.3");
    writeFileSync(join(folder, "Cargo.lock"), "");
    expect(() => versionFiles(folder, "2.1.0")).toThrow();
    expect(JSON.parse(readFileSync(join(folder, "package.json"), "utf8")).version).toBe(
      "2.1.0-rc.3",
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
