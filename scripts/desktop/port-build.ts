// Prepare the x64 desktop bundles in a clean native runner.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { versionFiles } from "./release";

const win = process.platform === "win32";
if (process.arch !== "x64" || (!win && process.platform !== "linux"))
  throw Error("Use Linux or Windows x64");
const version = versionFiles(".");
const suffix = win ? ".exe" : "";
const platform = win ? "win" : "linux";
const triple = win ? "x86_64-pc-windows-msvc" : "x86_64-unknown-linux-gnu";
const cache = resolve("target/pdf-build");
const runtime = resolve("target/pdf-runtime");
const downloads = resolve("target/port-downloads");
const mkdir = (dir: string) => mkdirSync(dir, { recursive: true });
function run(command: string, ...args: string[]) {
  execFileSync(command, args, { stdio: "inherit" });
}
const pins = new Map(
  readFileSync("scripts/desktop/pdf-assets.sha256", "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const [digest, name] = line.split(/\s+/);
      return [name, digest] as const;
    }),
);
function fetchFile(name: string, url: string) {
  const dest = join(cache, name);
  const check = () =>
    existsSync(dest) &&
    createHash("sha256").update(readFileSync(dest)).digest("hex") === pins.get(name);
  if (!check()) run(win ? "curl.exe" : "curl", "--retry", "3", "-fsSL", url, "-o", dest);
  if (!check()) throw Error(`Bad checksum for ${name}`);
  return dest;
}
function unpack(file: string, target: string) {
  mkdir(target);
  run("tar", "-xzf", file, "-C", target);
}
const pdfium = join(cache, "pdfium");
const lept = join(cache, "leptonica-1.87.0");
const tess = join(cache, "tesseract-5.5.6");
const prefix = join(cache, "static").replaceAll("\\", "/");
const packs =
  "https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/87416418657359cb625c412a48b6e1d6d41c29bd";
mkdir(join(cache, "tessdata"));
for (const dir of [runtime, downloads]) rmSync(dir, { recursive: true, force: true });
for (const dir of ["bin", "Frameworks", "Resources/licenses", "Resources/tessdata"])
  mkdir(join(runtime, dir));
unpack(
  fetchFile(
    "leptonica.tgz",
    "https://codeload.github.com/DanBloomberg/leptonica/tar.gz/refs/tags/1.87.0",
  ),
  cache,
);
unpack(
  fetchFile(
    "tesseract.tgz",
    "https://codeload.github.com/tesseract-ocr/tesseract/tar.gz/refs/tags/5.5.6",
  ),
  cache,
);
const pdf = `pdfium-${platform}-x64.tgz`;
unpack(
  fetchFile(
    pdf,
    `https://github.com/bblanchon/pdfium-binaries/releases/download/chromium/8230/${pdf}`,
  ),
  pdfium,
);
function install(source: string, path: string) {
  cpSync(source, join(runtime, path), { recursive: true });
}
install(
  join(pdfium, win ? "bin/pdfium.dll" : "lib/libpdfium.so"),
  win ? "Frameworks/pdfium.dll" : "Frameworks/libpdfium.so",
);
install(join(pdfium, "licenses"), "Resources/licenses/PDFium");
install(join(pdfium, "LICENSE"), "Resources/licenses/pdfium-binaries.txt");
install(join(tess, "LICENSE"), "Resources/licenses/tesseract.txt");
install(join(lept, "leptonica-license.txt"), "Resources/licenses/leptonica-license.txt");
install("crates/rowbin/catalog/LICENSE", "Resources/licenses/models.dev.txt");
install(fetchFile("tessdata.LICENSE", `${packs}/LICENSE`), "Resources/licenses/tessdata.LICENSE");
for (const lang of ["eng", "rus", "fra", "spa", "por", "deu", "ita", "ukr", "osd"]) {
  const filename = `${lang}.traineddata`;
  install(
    fetchFile(`tessdata/${filename}`, `${packs}/${filename}`),
    `Resources/tessdata/${filename}`,
  );
}
install(join(tess, "tessdata/pdf.ttf"), "Resources/tessdata/pdf.ttf");
function compile(src: string, flags: string[]) {
  const out = `${src}-build`;
  run(
    "cmake",
    "-S",
    src,
    "-B",
    out,
    `-DCMAKE_INSTALL_PREFIX=${prefix}`,
    "-DCMAKE_BUILD_TYPE=Release",
    "-DBUILD_SHARED_LIBS=OFF",
    ...flags,
  );
  run("cmake", "--build", out, "--config", "Release", "--target", "install", "--parallel", "3");
}
compile(lept, [
  "-DSW_BUILD=OFF",
  ...["PNG", "GIF", "JPEG", "TIFF", "WEBP", "OPENJPEG", "ZLIB"].map((k) => `-DENABLE_${k}=OFF`),
]);
compile(tess, [
  `-DCMAKE_PREFIX_PATH=${prefix}`,
  `-DLeptonica_DIR=${prefix}/lib/cmake/leptonica`,
  "-DCMAKE_CXX_FLAGS=-DTESSERACT_DISABLE_DEBUG_FONTS",
  "-DBUILD_TRAINING_TOOLS=OFF",
  "-DGRAPHICS_DISABLED=ON",
  "-DDISABLE_TIFF=ON",
  "-DDISABLE_ARCHIVE=ON",
  "-DDISABLE_CURL=ON",
  "-DENABLE_NATIVE=OFF",
  "-DOPENMP_BUILD=OFF",
]);
const ocr = `bin/tesseract${suffix}`;
install(join(prefix, ocr), ocr);
run(join(runtime, ocr), "--tessdata-dir", join(runtime, "Resources/tessdata"), "--list-langs");
run("cargo", "build", "--locked", "--release", "-p", "rowbin");
const bin = `target/release/rowbin${suffix}`;
mkdir("src-tauri/binaries");
copyFileSync(bin, `src-tauri/binaries/rowbin-${triple}${suffix}`);
run("bun", "scripts/desktop/notices.ts", join(runtime, "Notices.txt"), triple);
run(
  "bun",
  "x",
  "--no-install",
  "tauri",
  "build",
  "--no-sign",
  "--bundles",
  win ? "nsis" : "deb,appimage",
);
mkdir(downloads);
if (win) {
  const portable = resolve("target/portable");
  rmSync(portable, { recursive: true, force: true });
  mkdir(portable);
  copyFileSync(bin, join(portable, "rowbin.exe"));
  copyFileSync("target/release/rowbin-desktop.exe", join(portable, "rowbin-desktop.exe"));
  cpSync(runtime, join(portable, "pdf-runtime"), { recursive: true });
  run(
    "tar",
    "-a",
    "-cf",
    join(downloads, `Rowbin-${version}-windows-x64-portable.zip`),
    "-C",
    portable,
    ".",
  );
}
