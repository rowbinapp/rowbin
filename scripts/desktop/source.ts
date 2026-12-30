/** Archive the standalone desktop sources, fixtures and both test suites.
 * Include only explicit project files. Local profiles and credentials stay out. */
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { downloadNames, versionFiles } from "./release";

const project = resolve(import.meta.dir, "../..");
const { source } = downloadNames(versionFiles(project)).mac;
const name = source.slice(0, -".tar.gz".length);
const output = join(project, "release", source);
mkdirSync(dirname(output), { recursive: true });
mkdirSync(join(project, "target"), { recursive: true });
const temp = mkdtempSync(join(project, "target", "source-"));
const root = join(temp, name);
function copy(path: string) {
  const dest = join(root, path);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(join(project, path), dest);
}

try {
  for (const path of [
    ".github/release.yml",
    ".github/pull_request_template.md",
    ".github/workflows/ports.yml",
    ".github/workflows/release.yml",
    ".github/workflows/release-labels.yml",
    ".github/workflows/pull-request.yml",
    "README.md",
    "ARCHITECTURE.md",
    "assets/readme/mac.svg",
    "assets/readme/rust.svg",
    "assets/readme/mcp.svg",
    "assets/readme/license.svg",
    "assets/readme/quarterly-sales.png",
    "assets/readme/dataset-view.png",
    "assets/readme/invoice-evidence.png",
    "assets/readme/agent-review.png",
    "AGENTS.md",
    "LICENSE",
    ".gitattributes",
    ".gitignore",
    "package.json",
    "bun.lock",
    "biome.json",
    "tsconfig.json",
    "playwright.config.ts",
    "Cargo.lock",
    "Cargo.toml",
    "crates/rowbin/Cargo.toml",
    "crates/rowbin/catalog/LICENSE",
    "crates/rowbin/catalog/README.md",
    ...readdirSync(join(project, "crates/rowbin/catalog"))
      .filter((file) => /^\d{4}-\d{2}-\d{2}\.json\.gz$/.test(file))
      .map((file) => join("crates/rowbin/catalog", file)),
    "crates/transport/Cargo.toml",
    "src-tauri/Cargo.toml",
    "src-tauri/build.rs",
    "src-tauri/tauri.conf.json",
    "src-tauri/tauri.windows.conf.json",
    "src-tauri/tauri.linux.conf.json",
    ...["Cedar.txt", "Harbor.md", "Linden.txt", "Willow.md", "Teams.csv"].map((name) =>
      join("desktop/examples/Invoices", name),
    ),
    "desktop/examples/Sales.csv",
    "desktop/examples/Spring plan.md",
    "desktop/Start here.md",
    "desktop/index.html",
    "desktop/icon.svg",
    "desktop/vite.config.ts",
  ])
    copy(path);
  for (const folder of [
    "crates/rowbin/src",
    "crates/rowbin/examples",
    "crates/transport/src",
    "desktop/src",
    "desktop/tests",
    "e2e",
    "scripts/desktop",
    "src-tauri/capabilities",
    "src-tauri/icons",
    "src-tauri/src",
  ]) {
    for (const item of readdirSync(join(project, folder), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (
        item.isFile() &&
        /\.(?:ts|tsx|css|rs|json|swift|sh|sha256|png|icns|ico|pdf|parquet)$/.test(item.name)
      )
        copy(join(item.parentPath, item.name).slice(project.length + 1));
    }
  }
  execFileSync(
    "tar",
    [
      "--uid",
      "0",
      "--gid",
      "0",
      "--uname",
      "root",
      "--gname",
      "wheel",
      "-czf",
      join(temp, source),
      "-C",
      temp,
      name,
    ],
    {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    },
  );
  writeFileSync(
    join(temp, `${source}.sha256`),
    execFileSync("shasum", ["-a", "256", source], { cwd: temp }),
  );
  // Move previous outputs aside so a case-insensitive volume uses the new spelling.
  for (const file of [source, `${source}.sha256`]) {
    const dest = join(project, "release", file);
    if (existsSync(dest)) renameSync(dest, join(temp, `previous-${file}`));
    renameSync(join(temp, file), dest);
  }
  console.log(`Desktop source archive written to ${output}`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
