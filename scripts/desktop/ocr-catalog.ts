// Fetch and verify SHA-256 checksums for Rowbin's curated offline OCR language catalog
// pinned to a fixed tesseract-ocr/tessdata_fast commit.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const COMMIT = "87416418657359cb625c412a48b6e1d6d41c29bd";
const BASE_URL = `https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/${COMMIT}`;

type Script =
  | "latin"
  | "cyrillic"
  | "greek"
  | "arabic"
  | "hebrew"
  | "cjk"
  | "devanagari"
  | "thai"
  | "other";

interface LanguageMeta {
  code: string;
  name: string;
  nativeName: string;
  script: Script;
  rtl?: boolean;
  cjk?: boolean;
  bundled?: boolean;
  locales: string[];
}

const LANGUAGES: LanguageMeta[] = [
  // Bundled core (8)
  {
    code: "eng",
    name: "English",
    nativeName: "English",
    script: "latin",
    bundled: true,
    locales: ["en"],
  },
  {
    code: "rus",
    name: "Russian",
    nativeName: "Русский",
    script: "cyrillic",
    bundled: true,
    locales: ["ru"],
  },
  {
    code: "deu",
    name: "German",
    nativeName: "Deutsch",
    script: "latin",
    bundled: true,
    locales: ["de"],
  },
  {
    code: "fra",
    name: "French",
    nativeName: "Français",
    script: "latin",
    bundled: true,
    locales: ["fr"],
  },
  {
    code: "spa",
    name: "Spanish",
    nativeName: "Español",
    script: "latin",
    bundled: true,
    locales: ["es"],
  },
  {
    code: "por",
    name: "Portuguese",
    nativeName: "Português",
    script: "latin",
    bundled: true,
    locales: ["pt"],
  },
  {
    code: "ita",
    name: "Italian",
    nativeName: "Italiano",
    script: "latin",
    bundled: true,
    locales: ["it"],
  },
  {
    code: "ukr",
    name: "Ukrainian",
    nativeName: "Українська",
    script: "cyrillic",
    bundled: true,
    locales: ["uk"],
  },
  // Additional European & Latin (20)
  { code: "nld", name: "Dutch", nativeName: "Nederlands", script: "latin", locales: ["nl"] },
  { code: "pol", name: "Polish", nativeName: "Polski", script: "latin", locales: ["pl"] },
  { code: "ces", name: "Czech", nativeName: "Čeština", script: "latin", locales: ["cs"] },
  { code: "slk", name: "Slovak", nativeName: "Slovenčina", script: "latin", locales: ["sk"] },
  { code: "hun", name: "Hungarian", nativeName: "Magyar", script: "latin", locales: ["hu"] },
  { code: "ron", name: "Romanian", nativeName: "Română", script: "latin", locales: ["ro"] },
  { code: "swe", name: "Swedish", nativeName: "Svenska", script: "latin", locales: ["sv"] },
  {
    code: "nor",
    name: "Norwegian",
    nativeName: "Norsk",
    script: "latin",
    locales: ["no", "nb", "nn"],
  },
  { code: "dan", name: "Danish", nativeName: "Dansk", script: "latin", locales: ["da"] },
  { code: "fin", name: "Finnish", nativeName: "Suomi", script: "latin", locales: ["fi"] },
  { code: "tur", name: "Turkish", nativeName: "Türkçe", script: "latin", locales: ["tr"] },
  { code: "cat", name: "Catalan", nativeName: "Català", script: "latin", locales: ["ca"] },
  { code: "hrv", name: "Croatian", nativeName: "Hrvatski", script: "latin", locales: ["hr"] },
  { code: "slv", name: "Slovenian", nativeName: "Slovenščina", script: "latin", locales: ["sl"] },
  { code: "lit", name: "Lithuanian", nativeName: "Lietuvių", script: "latin", locales: ["lt"] },
  { code: "lav", name: "Latvian", nativeName: "Latviešu", script: "latin", locales: ["lv"] },
  { code: "est", name: "Estonian", nativeName: "Eesti", script: "latin", locales: ["et"] },
  {
    code: "ind",
    name: "Indonesian",
    nativeName: "Bahasa Indonesia",
    script: "latin",
    locales: ["id"],
  },
  { code: "msa", name: "Malay", nativeName: "Bahasa Melayu", script: "latin", locales: ["ms"] },
  { code: "vie", name: "Vietnamese", nativeName: "Tiếng Việt", script: "latin", locales: ["vi"] },
  // Greek, additional Cyrillic & Caucasian (6)
  { code: "ell", name: "Greek", nativeName: "Ελληνικά", script: "greek", locales: ["el"] },
  { code: "bul", name: "Bulgarian", nativeName: "Български", script: "cyrillic", locales: ["bg"] },
  { code: "srp", name: "Serbian", nativeName: "Српски", script: "cyrillic", locales: ["sr"] },
  {
    code: "bel",
    name: "Belarusian",
    nativeName: "Беларуская",
    script: "cyrillic",
    locales: ["be"],
  },
  { code: "kaz", name: "Kazakh", nativeName: "Қазақша", script: "cyrillic", locales: ["kk"] },
  { code: "kat", name: "Georgian", nativeName: "ქართული", script: "other", locales: ["ka"] },
  // RTL scripts (4)
  {
    code: "ara",
    name: "Arabic",
    nativeName: "العربية",
    script: "arabic",
    rtl: true,
    locales: ["ar"],
  },
  {
    code: "heb",
    name: "Hebrew",
    nativeName: "עברית",
    script: "hebrew",
    rtl: true,
    locales: ["he", "iw"],
  },
  {
    code: "fas",
    name: "Persian",
    nativeName: "فارسی",
    script: "arabic",
    rtl: true,
    locales: ["fa"],
  },
  { code: "urd", name: "Urdu", nativeName: "اردو", script: "arabic", rtl: true, locales: ["ur"] },
  // CJK (4)
  {
    code: "chi_sim",
    name: "Chinese (Simplified)",
    nativeName: "简体中文",
    script: "cjk",
    cjk: true,
    locales: ["zh-hans", "zh-cn", "zh-sg", "zh"],
  },
  {
    code: "chi_tra",
    name: "Chinese (Traditional)",
    nativeName: "繁體中文",
    script: "cjk",
    cjk: true,
    locales: ["zh-hant", "zh-tw", "zh-hk", "zh-mo"],
  },
  {
    code: "jpn",
    name: "Japanese",
    nativeName: "日本語",
    script: "cjk",
    cjk: true,
    locales: ["ja"],
  },
  {
    code: "kor",
    name: "Korean",
    nativeName: "한국어",
    script: "cjk",
    cjk: false,
    locales: ["ko"],
  },
  // South & Southeast Asian (4)
  { code: "hin", name: "Hindi", nativeName: "हिन्दी", script: "devanagari", locales: ["hi"] },
  { code: "ben", name: "Bengali", nativeName: "বাংলা", script: "other", locales: ["bn"] },
  { code: "tam", name: "Tamil", nativeName: "தமிழ்", script: "other", locales: ["ta"] },
  { code: "tha", name: "Thai", nativeName: "ไทย", script: "thai", locales: ["th"] },
];

const root = resolve(import.meta.dir, "../..");
const cacheDir = join(root, "target/pdf-build/tessdata");
mkdirSync(cacheDir, { recursive: true });

const bundledPins = new Map(
  readFileSync(join(root, "scripts/desktop/pdf-assets.sha256"), "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const [digest, file] = line.split(/\s+/);
      return [file, digest] as const;
    }),
);

async function fetchPack(code: string): Promise<{ bytes: number; sha256: string }> {
  const cached = join(cacheDir, `${code}.traineddata`);
  let data: Buffer;
  if (existsSync(cached)) {
    data = readFileSync(cached);
  } else {
    const res = await fetch(`${BASE_URL}/${code}.traineddata`);
    if (!res.ok) throw Error(`Failed to fetch ${code}.traineddata (${res.status})`);
    data = Buffer.from(await res.arrayBuffer());
    writeFileSync(cached, data);
  }
  const sha256 = createHash("sha256").update(data).digest("hex");
  return { bytes: data.length, sha256 };
}

async function main() {
  const entries = [];
  for (const lang of LANGUAGES) {
    const { bytes, sha256 } = await fetchPack(lang.code);
    if (lang.bundled) {
      const expected = bundledPins.get(`tessdata/${lang.code}.traineddata`);
      if (expected !== sha256)
        throw Error(`Bundled checksum mismatch for ${lang.code}: ${sha256} !== ${expected}`);
    }
    entries.push({
      code: lang.code,
      name: lang.name,
      nativeName: lang.nativeName,
      script: lang.script,
      rtl: Boolean(lang.rtl),
      cjk: Boolean(lang.cjk),
      bundled: Boolean(lang.bundled),
      bytes,
      sha256,
      locales: lang.locales,
    });
  }
  const out = join(root, "crates/rowbin/src/pdf/tessdata_catalog.json");
  writeFileSync(out, `${JSON.stringify({ commit: COMMIT, packs: entries }, null, 2)}\n`);
  console.log(`Wrote ${entries.length} pinned OCR packs to ${out}`);
}

await main();
