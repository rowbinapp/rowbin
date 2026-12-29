/** Include upstream license text with the installed app, including offline fonts. */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const destination = process.argv[2];
if (!destination) throw Error("Pass a destination for third-party notices.");
const text = (path: string) => readFileSync(path, "utf-8");
const included = new Map<string, Set<string>>();
const packages = new Set<string>();
function record(dir: string, label: string) {
  packages.add(label);
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (
      !/^(licen[cs]e|notice|copyright|third[-_]party[-_]notices|copying)(?:[._-].*)?$/i.test(
        item.name,
      ) &&
      item.name.toUpperCase() !== "LICENSES"
    )
      continue;
    const path = join(dir, item.name);
    const files = item.isDirectory()
      ? readdirSync(path, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name))
      : [path];
    for (const file of files) {
      const content = text(file).trim();
      if (!content || content.includes("\0")) continue;
      const labels = included.get(content) ?? new Set();
      labels.add(label);
      included.set(content, labels);
    }
  }
}
const rust = JSON.parse(
  execFileSync(
    "cargo",
    [
      "metadata",
      "--format-version",
      "1",
      "--filter-platform",
      process.argv[3] ?? "aarch64-apple-darwin",
      "--locked",
    ],
    { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  ),
) as {
  packages: Array<{
    name: string;
    version: string;
    source?: string;
    manifest_path: string;
    license?: string;
  }>;
};
for (const lib of rust.packages) {
  if (lib.source)
    record(
      dirname(lib.manifest_path),
      `${lib.name} ${lib.version} (${lib.license ?? "see package"})`,
    );
}
record(join(root, "crates/rowbin/catalog"), "models.dev catalog (MIT)");
record(
  join(root, "target/pdf-runtime/Resources"),
  "PDFium 8230, Tesseract 5.5.6, tessdata_fast, Leptonica 1.87.0",
);
const visited = new Set<string>();
function npm(name: string, parent = root) {
  let from = parent;
  while (!existsSync(join(from, "node_modules", name, "package.json"))) {
    if (from === root || dirname(from) === from) return;
    from = dirname(from);
  }
  const dir = join(from, "node_modules", name);
  if (visited.has(dir)) return;
  visited.add(dir);
  const meta = JSON.parse(text(join(dir, "package.json")));
  record(dir, `${name} ${meta.version} (${meta.license ?? "see package"})`);
  for (const dep of Object.keys(meta.dependencies ?? {})) npm(dep, dir);
}
for (const dep of [
  "react",
  "react-dom",
  "lucide-react",
  "@tauri-apps/api",
  "@tauri-apps/plugin-dialog",
  "@betteroffice/docx",
  "@betteroffice/docx-react",
  "@betteroffice/fonts",
  "@betteroffice/fonts-latin",
  "@betteroffice/xlsx",
  "@betteroffice/xlsx-react",
  "@codemirror/view",
  "@codemirror/commands",
  "@codemirror/lang-markdown",
  "@codemirror/search",
  "codemirror",
  "@fontsource-variable/geist",
  "@fontsource-variable/geist-mono",
  "@tanstack/react-virtual",
  "papaparse",
  "react-markdown",
  "remark-gfm",
])
  npm(dep);

const entries = Array.from(included, ([body, labels]) =>
  [Array.from(labels).sort().join("\n"), body].join("\n\n"),
);
writeFileSync(
  destination,
  [
    "Rowbin",
    text(join(root, "LICENSE")),
    "Third-party notices",
    Array.from(packages).sort().join("\n"),
    ...entries,
  ].join("\n\n------------------------------------\n\n"),
);
