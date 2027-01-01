import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/;
function versionOf(tag: string) {
  if (!tag.startsWith("v") || !versionPattern.test(tag.slice(1)))
    throw Error("Expected vX.Y.Z or vX.Y.Z-rc.N");
  return tag.slice(1);
}

export function downloadNames(version: string) {
  const prefix = `rowbin-${versionOf(`v${version}`)}`;
  return {
    mac: {
      dmg: `${prefix}-arm64.dmg`,
      pkg: `${prefix}-arm64.pkg`,
      portable: `${prefix}-arm64-portable.zip`,
      source: `${prefix}-source.tar.gz`,
    },
    linux: {
      appimage: `${prefix}-linux-x64.appimage`,
      deb: `${prefix}-linux-x64.deb`,
    },
    windows: {
      portable: `${prefix}-windows-x64-portable.zip`,
      setup: `${prefix}-windows-x64-setup.exe`,
      msi: `${prefix}-windows-x64.msi`,
    },
  };
}

// Only the installer metadata needs a numeric version. Keep -rc.N on the app and downloads.
export function wixVersion(version: string) {
  return versionOf(`v${version}`).replace("-rc.", ".");
}

export function releaseMeta(tag: string, tags: string[]) {
  const version = versionOf(tag);
  const prerelease = version.includes("-");
  const versions = tags
    .filter((t) => t.startsWith("v") && versionPattern.test(t.slice(1)))
    .map((t) => t.slice(1))
    .filter((v) => prerelease || !v.includes("-"))
    .sort(Bun.semver.order);
  const previous = versions.filter((v) => Bun.semver.order(v, version) < 0).at(-1);
  return {
    version,
    prerelease,
    latest: !prerelease && versions.every((v) => Bun.semver.order(v, version) <= 0),
    previous: previous ? `v${previous}` : "",
  };
}

export function labels(title: string) {
  const match =
    /^(feat|fix|perf|docs|refactor|test|chore|ci|build|revert)(\([a-z0-9._/-]+\))?(!)?: \S.*$/.exec(
      title,
    );
  if (!match || title.length >= 72)
    throw Error(
      "Use a Conventional Commit title under 72 characters, e.g. feat(charts): add labels",
    );
  const [, type, scope, breaking] = match;
  if (type === "chore" && scope === "(release)") return ["ignore-for-release"];
  const mapping: Record<string, string> = {
    feat: "feature",
    fix: "bug",
    perf: "performance",
    docs: "documentation",
  };
  return [...(breaking ? ["breaking"] : []), mapping[type] ?? "maintenance"];
}

const text = (path: string) => readFileSync(path, "utf8");
function verifyDownloads() {
  const names = downloadNames(versionFiles("."));
  const sums: string[] = [];
  for (const [platform, assets] of [
    ["macOS", names.mac],
    ["Linux", names.linux],
    ["Windows", names.windows],
  ] as const) {
    const files = Object.values(assets);
    const actual = execFileSync("shasum", ["-a", "256", ...files], {
      cwd: "downloads",
      encoding: "utf8",
    })
      .trimEnd()
      .split("\n");
    // sha256sum --binary on the Windows and Linux runners uses a '*' marker.
    const expected = text(`downloads/${platform}.sha256`)
      .trimEnd()
      .split(/\r?\n/)
      .map((line) => line.replace(" *", "  "))
      .sort();
    if (actual.toSorted().join("\n") !== expected.join("\n"))
      throw Error(`Invalid ${platform} downloads or checksums`);
    sums.push(...actual);
  }
  writeFileSync("downloads/SHA256SUMS", `${sums.join("\n")}\n`);
}

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
const ident = ["rowbin", "rowbin-desktop", "rowbin-transport"];

export function versionFiles(root: string, next?: string) {
  const read = (name: string) => text(join(root, name));
  const pkg = read("package.json");
  const version: string = JSON.parse(pkg).version;
  versionOf(`v${version}`);
  if (next !== undefined) versionOf(`v${next}`);
  const target = next ?? version;
  const files = new Map<string, string>();
  function update(name: string, pattern: RegExp) {
    const data = read(name);
    let found = 0;
    const result = data.replace(pattern, (_, prefix, current) => {
      if (current !== version) throw Error(`${name} disagrees with package.json`);
      found++;
      return `${prefix + target}"`;
    });
    if (found !== 1) throw Error(`Missing or ambiguous version in ${name}`);
    files.set(name, result);
  }
  for (const name of ["package.json", "src-tauri/tauri.conf.json"])
    update(name, /^( {2}"version":\s*")([^"]+)"/gm);
  update("Cargo.toml", /(\[workspace\.package\][^[]*?\nversion\s*=\s*")([^"]+)"/g);
  let lock = read("Cargo.lock");
  const newline = lock.includes("\r\n") ? "\r\n" : "\n";
  for (const name of ident) {
    const prefix = `[[package]]${newline}name = "${name}"${newline}version = "`;
    const from = `${prefix + version}"`;
    if (lock.split(from).length !== 2) throw Error(`Cargo.lock mismatch for ${name}`);
    lock = lock.replace(from, `${prefix + target}"`);
  }
  files.set("Cargo.lock", lock);
  if (next !== undefined) for (const [file, body] of files) writeFileSync(join(root, file), body);
  return target;
}

export function compatibility(read: (path: string) => string) {
  function number(path: string, constant: string) {
    const match = read(path).match(new RegExp(`pub const ${constant}: (?:u32|i64) = (\\d+);`));
    if (!match) throw Error(`Cannot determine ${constant} in ${path}`);
    return Number(match[1]);
  }
  return {
    protocol: number("crates/transport/src/lib.rs", "VERSION"),
    schema: number("crates/rowbin/src/versions.rs", "SCHEMA"),
  };
}
const at = (ref: string) => compatibility((path) => git("show", `${ref}:${path}`));
type Compatibility = ReturnType<typeof compatibility>;
export function checkUpgrade(before: Compatibility, after: Compatibility, body: string) {
  if (before.protocol === after.protocol && before.schema === after.schema) return;
  const section = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/^## Upgrade notes\s*$/im)[1]
    ?.split(/^##? /m)[0]
    .trim();
  if (!section || /^(none|n\/a|no changes)\b/i.test(section))
    throw Error("Describe schema or protocol upgrade steps under ## Upgrade notes");
}

export function notes(tag: string, current: Compatibility, previous?: Compatibility) {
  const launch = tag === "v0.7.0";
  const lines: string[] = [];
  if (launch)
    lines.push(
      "## Rowbin for Mac",
      "",
      "Work offline with documents and spreadsheets. Query files with SQL, chart results, search scanned PDFs with OCR, and review edits from MCP clients. The desktop app and CLI share one local workspace.",
      "",
    );
  if (tag === "v0.11.0")
    lines.push(
      "## What's new in Rowbin 0.11.0",
      "",
      "- **Connect your agent.** Run `rowbin mcp install claude` for Claude Code. Choose a folder, review access and confirm. Run `rowbin mcp clients` for other clients and setup options.",
      "- **Repeat a register review.** Choose **Register → Save as workflow** in a project. Preview new and changed files, check the evidence and correct or skip exceptions before applying the changes. Workflows run on demand and start private.",
      "",
      "## Before your next save",
      "",
      "The default history limit drops from 30 to 10 versions per file. Explicit limits stay in effect. To keep the old default, run `rowbin versions limit 30` before saving. Each file’s next save can trim older unprotected versions.",
      "",
      "Quit older clients and update the app, CLI and MCP server together to use workflows. Rowbin 0.10.0 and 0.11.0 share protocol 10 and database schema 10. If you’re upgrading from an earlier release, [back up your profile first](https://github.com/rowbinapp/rowbin/blob/v0.11.0/README.md#upgrade-notes).",
      "",
    );
  const schema = launch || (previous && current.schema !== previous.schema);
  const protocol = launch || (previous && current.protocol !== previous.protocol);
  if (schema || protocol) {
    lines.push(
      "## Before upgrading ⚠️",
      "",
      "Close older Rowbin windows and clients. Allow five minutes for the service to stop.",
    );
    if (schema)
      lines.push(
        "Back up your closed Rowbin profile before first launch. Rowbin upgrades the workspace to schema " +
          current.schema +
          ". Older versions cannot open an upgraded workspace.",
      );
    if (protocol)
      lines.push(
        `Update the app, CLI and MCP servers together to use protocol ${current.protocol}.`,
      );
    lines.push("");
  }
  lines.push(
    "## Install",
    "",
    "**macOS 14+ on Apple Silicon** · Open the DMG and drag Rowbin.app to Applications. Choose the PKG to also install the CLI in `/usr/local/bin/rowbin`. For a portable copy, unzip the archive and keep the CLI beside Rowbin.app. Open Start here.md for examples.",
    "",
    "The app is ad hoc signed and the installer is unsigned. Neither is notarized. If macOS blocks the download, [build from source](https://github.com/rowbinapp/rowbin/blob/" +
      tag +
      "/README.md#quick-start).",
    "",
    "**Linux x64** · Install the DEB or make the AppImage executable. Run the AppImage with `--cli` to use the bundled CLI.",
    "",
    "**Windows x64** · Choose the setup EXE for your account or the MSI for all users. Both are unsigned. For a portable copy, extract the entire Windows ZIP. Launch `rowbin-desktop.exe` for the app and `rowbin.exe` for the CLI. WebView2 is required.",
    "",
    "Compare your download with `SHA256SUMS` using `shasum -a 256`, `sha256sum` or PowerShell’s `Get-FileHash`.",
  );
  return lines.join("\n");
}

if (import.meta.main) {
  const [command, arg] = process.argv.slice(2);
  switch (command) {
    case "checksums":
      verifyDownloads();
      break;
    case "assets":
      console.log(JSON.stringify(downloadNames(versionFiles("."))));
      break;
    case "version":
      if (!arg) throw Error("Pass X.Y.Z or X.Y.Z-rc.N");
      console.log(versionFiles(".", arg));
      break;
    case "check":
      if (versionFiles(".") !== versionOf(arg))
        throw Error("Tag must match the committed product version");
      break;
    case "pr":
      console.log(labels(process.env.PR_TITLE ?? "").join("\n"));
      if (process.env.BASE_SHA)
        checkUpgrade(at(process.env.BASE_SHA), at("HEAD"), process.env.PR_BODY ?? "");
      break;
    case "meta": {
      const meta = releaseMeta(arg, text("published-tags.txt").split(/\r?\n/));
      if (versionFiles(".") !== meta.version) throw Error("Mismatched version");
      writeFileSync(
        "notes.md",
        notes(arg, at("HEAD"), meta.previous ? at(meta.previous) : undefined),
      );
      for (const [key, value] of Object.entries(meta)) console.log(`${key}=${value}`);
      break;
    }
    default:
      throw Error("Unknown release command");
  }
}
