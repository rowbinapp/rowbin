import { ChevronDown, Download, FolderUp, Search, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  asError,
  basename,
  chooseTraineddata,
  type OcrPack,
  type OcrPackList,
  rpc,
} from "./bridge";
import { formatBytes, IconButton, Loader } from "./ui";
import type { Workbench } from "./workbench";
import "./ocrLanguages.css";

let cachedPacks: OcrPackList | null = null;
const subscribers = new Set<(list: OcrPackList) => void>();

function publish(list: OcrPackList) {
  cachedPacks = list;
  for (const fn of subscribers) fn(list);
}

export function invalidateOcrPacks() {
  cachedPacks = null;
}

export async function loadOcrPacks(force = false): Promise<OcrPackList> {
  if (!force && cachedPacks) return cachedPacks;
  const list = await rpc<OcrPackList>("ocrPacks");
  publish(list);
  return list;
}

export function useOcrPacks() {
  const [data, setData] = useState<OcrPackList | null>(cachedPacks);
  const [error, setError] = useState("");
  const refresh = useCallback(async (force = false) => {
    try {
      setError("");
      const next = await loadOcrPacks(force);
      setData(next);
      return next;
    } catch (e) {
      setError(asError(e));
      return null;
    }
  }, []);
  useEffect(() => {
    subscribers.add(setData);
    void refresh(false);
    return () => {
      subscribers.delete(setData);
    };
  }, [refresh]);
  return { data, error, refresh, setData: publish };
}

export function languageDisplayName(code: string, packs?: OcrPack[]) {
  const found = packs?.find((p) => p.code === code);
  return found ? found.name : code;
}

const osdScriptMap: Record<string, { script: string; label: string; query: string }> = {
  latin: { script: "latin", label: "Latin", query: "" },
  cyrillic: { script: "cyrillic", label: "Cyrillic", query: "cyrillic" },
  greek: { script: "greek", label: "Greek", query: "greek" },
  arabic: { script: "arabic", label: "Arabic", query: "arabic" },
  hebrew: { script: "hebrew", label: "Hebrew", query: "hebrew" },
  han: { script: "cjk", label: "Chinese", query: "chinese" },
  hans: { script: "cjk", label: "Chinese", query: "chinese" },
  hant: { script: "cjk", label: "Chinese", query: "chinese" },
  japanese: { script: "cjk", label: "Japanese", query: "japanese" },
  hangul: { script: "cjk", label: "Korean", query: "korean" },
  devanagari: { script: "devanagari", label: "Hindi / Devanagari", query: "hindi" },
  thai: { script: "thai", label: "Thai", query: "thai" },
};

export function scriptMismatch(
  detectedScript: string | undefined,
  activeCodes: string[],
  packs: OcrPack[] | undefined,
): { label: string; query: string } | null {
  if (!detectedScript || !packs?.length) return null;
  const info = osdScriptMap[detectedScript.toLowerCase()];
  if (!info) return null;
  const covered = activeCodes.some((code) => {
    const meta = packs.find((p) => p.code === code);
    // Custom packs have unknown script metadata; avoid false mismatch banners.
    if (!meta || meta.custom) return true;
    return meta.script === info.script;
  });
  return covered ? null : { label: info.label, query: info.query };
}

export function OcrLanguagePicker({
  selected,
  onChange,
  compact = false,
  initialSearch = "",
  allowImport = true,
  onCatalogChange,
}: {
  selected: string[];
  onChange: (next: string[]) => void;
  compact?: boolean;
  initialSearch?: string;
  allowImport?: boolean;
  onCatalogChange?: (list: OcrPackList) => void;
}) {
  const { data, error: loadError, setData } = useOcrPacks();
  const [search, setSearch] = useState(initialSearch);
  const [busyCode, setBusyCode] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [importPath, setImportPath] = useState("");
  const [importCode, setImportCode] = useState("");
  const [importLabel, setImportLabel] = useState("");
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    if (initialSearch) setSearch(initialSearch);
  }, [initialSearch]);

  const installed = useMemo(() => data?.packs.filter((p) => p.installed) ?? [], [data]);
  const downloadable = useMemo(() => {
    const term = search.trim().toLowerCase();
    return (data?.packs ?? []).filter((p) => {
      if (p.installed) return false;
      if (!term) return true;
      return (
        p.name.toLowerCase().includes(term) ||
        p.nativeName.toLowerCase().includes(term) ||
        p.code.toLowerCase().includes(term) ||
        p.script.toLowerCase().includes(term)
      );
    });
  }, [data, search]);

  const recommended = useMemo(() => {
    if (!data?.recommendedPack) return null;
    const pack = data.packs.find((p) => p.code === data.recommendedPack && !p.installed);
    return pack ?? null;
  }, [data]);

  const toggle = (code: string, checked: boolean) => {
    const next = checked
      ? [...selected, code]
      : selected.length > 1
        ? selected.filter((item) => item !== code)
        : selected;
    onChange(next);
  };

  const installPack = async (code: string) => {
    setActionError("");
    setBusyCode(code);
    try {
      const updated = await rpc<OcrPackList>("ocrPackInstall", { code });
      setData(updated);
      onCatalogChange?.(updated);
      if (!selected.includes(code)) onChange([...selected, code]);
    } catch (e) {
      setActionError(asError(e));
    } finally {
      setBusyCode(null);
    }
  };

  const removePack = async (code: string) => {
    setActionError("");
    setBusyCode(code);
    try {
      const updated = await rpc<OcrPackList>("ocrPackRemove", { code });
      setData(updated);
      onCatalogChange?.(updated);
      if (selected.includes(code)) {
        const next = selected.filter((c) => c !== code);
        onChange(next.length ? next : ["eng"]);
      }
    } catch (e) {
      setActionError(asError(e));
    } finally {
      setBusyCode(null);
    }
  };

  const pickFile = async () => {
    setActionError("");
    try {
      const picked = await chooseTraineddata();
      if (!picked) return;
      setImportPath(picked);
      const stem = basename(picked)
        .replace(/\.traineddata$/i, "")
        .toLowerCase();
      if (/^[a-z]{3}(_[a-z]{2,6})?$/.test(stem) && stem !== "osd") setImportCode(stem);
    } catch (e) {
      setActionError(asError(e));
    }
  };

  const importPack = async () => {
    if (!importPath || !importCode.trim()) return;
    setActionError("");
    setImporting(true);
    try {
      const code = importCode.trim().toLowerCase();
      const updated = await rpc<OcrPackList>("ocrPackImport", {
        path: importPath,
        code,
        label: importLabel.trim() || undefined,
      });
      setData(updated);
      onCatalogChange?.(updated);
      if (!selected.includes(code)) onChange([...selected, code]);
      setImportPath("");
      setImportCode("");
      setImportLabel("");
      setImportOpen(false);
    } catch (e) {
      setActionError(asError(e));
    } finally {
      setImporting(false);
    }
  };

  if (!data && !loadError) return <Loader message="Loading OCR languages…" />;

  const error = actionError || loadError;

  return (
    <div className="ocr-picker">
      {recommended && (
        <div className="ocr-recommend">
          <span>
            System language detected: <strong>{recommended.name}</strong>
            {recommended.nativeName !== recommended.name && ` (${recommended.nativeName})`} ·{" "}
            {formatBytes(recommended.bytes)}
          </span>
          <button
            type="button"
            className="rb-btn"
            disabled={busyCode !== null}
            onClick={() => void installPack(recommended.code)}
          >
            {busyCode === recommended.code ? "Installing…" : "Install pack"}
          </button>
        </div>
      )}
      <fieldset className="ocr-installed">
        <legend>Offline languages</legend>
        {installed.map((pack) => (
          <div key={pack.code} className="ocr-lang-row">
            <label>
              <input
                type="checkbox"
                checked={selected.includes(pack.code)}
                onChange={(e) => toggle(pack.code, e.target.checked)}
              />
              <span className="ocr-lang-name" title={`${pack.name} (${pack.code})`}>
                {pack.name}
                {pack.nativeName !== pack.name && (
                  <span className="ocr-lang-native">{pack.nativeName}</span>
                )}
              </span>
            </label>
            {!pack.bundled && (
              <IconButton
                icon={Trash2}
                label={`Remove ${pack.name} pack`}
                disabled={busyCode !== null}
                onClick={() => void removePack(pack.code)}
              />
            )}
          </div>
        ))}
      </fieldset>
      {selected.length > 3 && (
        <p className="ocr-warn">
          Selecting more than 3 languages slows OCR and can reduce accuracy.
        </p>
      )}
      <details className="ocr-catalog" open={!compact || Boolean(initialSearch)}>
        <summary>
          <ChevronDown size={14} aria-hidden="true" />
          Add more languages ({data?.packs.filter((p) => !p.installed).length ?? 0} available)
        </summary>
        <div className="ocr-catalog-body">
          <label className="rb-search">
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              aria-label="Search OCR languages"
              placeholder="Search language, native name, or code (e.g. Greek, 日本語, ara)"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          <div className={`ocr-catalog-list ${compact ? "" : "tall"}`}>
            {downloadable.map((pack) => (
              <div key={pack.code} className="ocr-catalog-item">
                <div className="ocr-catalog-meta">
                  <span>
                    <strong>{pack.name}</strong>
                    {pack.nativeName !== pack.name && (
                      <span className="ocr-lang-native">{pack.nativeName}</span>
                    )}
                  </span>
                  <small>
                    {pack.code} · {formatBytes(pack.bytes)}
                  </small>
                </div>
                <button
                  type="button"
                  className="rb-btn"
                  disabled={busyCode !== null}
                  onClick={() => void installPack(pack.code)}
                >
                  <Download size={13} aria-hidden="true" />
                  {busyCode === pack.code ? "Installing…" : "Install"}
                </button>
              </div>
            ))}
            {downloadable.length === 0 && (
              <p className="muted">
                {search.trim()
                  ? "No downloadable language packs match that search."
                  : "All catalog language packs are installed."}
              </p>
            )}
          </div>
          {allowImport && (
            <div className="ocr-import">
              {importOpen ? (
                <>
                  <div className="ocr-import-row">
                    <button type="button" className="rb-btn" onClick={() => void pickFile()}>
                      <FolderUp size={13} aria-hidden="true" />
                      {importPath ? basename(importPath) : "Choose .traineddata file"}
                    </button>
                    <input
                      aria-label="Language code"
                      placeholder="Code (e.g. hye)"
                      value={importCode}
                      onChange={(e) => setImportCode(e.target.value)}
                    />
                    <input
                      aria-label="Display name"
                      placeholder="Label (optional)"
                      value={importLabel}
                      onChange={(e) => setImportLabel(e.target.value)}
                    />
                    <button
                      type="button"
                      className="rb-btn primary"
                      disabled={importing || !importPath || !importCode.trim()}
                      onClick={() => void importPack()}
                    >
                      {importing ? "Verifying…" : "Import"}
                    </button>
                    <button
                      type="button"
                      className="rb-btn"
                      disabled={importing}
                      onClick={() => setImportOpen(false)}
                    >
                      Cancel
                    </button>
                  </div>
                  <p className="muted">
                    Imports any Tesseract 5 LSTM <code>.traineddata</code> file locally without
                    network access.
                  </p>
                </>
              ) : (
                <button
                  type="button"
                  className="link"
                  style={{ alignSelf: "flex-start" }}
                  onClick={() => setImportOpen(true)}
                >
                  Import local .traineddata file…
                </button>
              )}
            </div>
          )}
        </div>
      </details>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function OcrSettings({ wb }: { wb: Workbench }) {
  const { data } = useOcrPacks();
  const currentDefault = wb.settings?.ocrLanguages || data?.defaultLanguages || "eng";
  const [selected, setSelected] = useState<string[]>(() =>
    currentDefault.split(",").filter(Boolean),
  );
  const [saving, setSaving] = useState(false);
  const [savedNote, setSavedNote] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    setSelected(currentDefault.split(",").filter(Boolean));
  }, [currentDefault]);

  const dirty = selected.join(",") !== currentDefault;

  const save = async () => {
    setSaving(true);
    setError("");
    setSavedNote("");
    try {
      const next = await wb.saveOcrLanguages(selected.join(","));
      setSelected(next.split(",").filter(Boolean));
      setSavedNote("Saved default OCR languages.");
    } catch (e) {
      setError(asError(e));
    } finally {
      setSaving(false);
    }
  };

  const reset = async () => {
    setSaving(true);
    setError("");
    setSavedNote("");
    try {
      const next = await wb.saveOcrLanguages(null);
      setSelected(next.split(",").filter(Boolean));
      setSavedNote(`Reset to system default (${next.replaceAll(",", " + ")}).`);
    } catch (e) {
      setError(asError(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <h3>OCR languages</h3>
      <p>
        Choose the default offline languages used for scanned PDFs, new projects, and CLI OCR.
        Additional packs are downloaded only when you click Install and verified with pinned SHA-256
        checksums.
      </p>
      <OcrLanguagePicker
        selected={selected}
        onChange={(next) => {
          setSelected(next);
          setSavedNote("");
        }}
        onCatalogChange={(list) => {
          if (wb.settings && wb.settings.ocrLanguages !== list.defaultLanguages) {
            wb.settings = { ...wb.settings, ocrLanguages: list.defaultLanguages };
            wb.notify();
          }
        }}
      />
      {data && (
        <p className="muted" style={{ marginTop: 10 }}>
          {data.packs.filter((p) => p.installed).length} packs installed
          {data.userBytes > 0 ? ` · ${formatBytes(data.userBytes)} downloaded locally` : ""}
          {data.systemLocale ? ` · System locale: ${data.systemLocale}` : ""}
        </p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {savedNote && (
        <p className="muted" role="status">
          {savedNote}
        </p>
      )}
      <div className="ocr-settings-actions">
        <button
          type="button"
          className="rb-btn primary"
          disabled={saving || !dirty}
          onClick={() => void save()}
        >
          {saving ? "Saving…" : "Save defaults"}
        </button>
        {data?.configuredLanguages && (
          <button type="button" className="rb-btn" disabled={saving} onClick={() => void reset()}>
            Reset to system default
          </button>
        )}
      </div>
    </div>
  );
}
