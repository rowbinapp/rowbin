const platform = globalThis.navigator?.platform ?? "";
const mac = platform.startsWith("Mac");
export const windows = platform.startsWith("Win");
export const credentialStore = mac
  ? "macOS Keychain"
  : windows
    ? "Windows Credential Manager"
    : "Secret Service";
export function shortcut(key: string, shift = false) {
  if (mac) return (shift ? "⇧⌘" : "⌘") + key;
  return (shift ? "Ctrl+Shift+" : "Ctrl+") + key;
}

// Keep drive and UNC roots intact, including canonical Windows paths returned
// by the service. Backslashes are ordinary filename characters on Unix.
function windowsRoot(path: string) {
  return /^(?:\\\\\?\\)?[a-z]:\\|^\\\\(?:\?\\UNC\\)?[^\\]+\\[^\\]+\\?/i.exec(path)?.[0];
}
export function fileName(path: string) {
  const separator = windowsRoot(path) ? "\\" : "/";
  return path.slice(path.lastIndexOf(separator) + 1) || path;
}
export function parentFolder(path: string) {
  const root = windowsRoot(path);
  const split = path.lastIndexOf(root ? "\\" : "/");
  if (root && split < root.length) return root;
  return path.slice(0, split) || "/";
}
export function pathInside(path: string, root: string) {
  if (!root) return false;
  if (!windowsRoot(root.replaceAll("/", "\\")))
    return path.startsWith(`${root.replace(/\/+$/, "")}/`);
  // A native picker and the service can return different prefixes for the same path.
  const normalize = (value: string) =>
    value
      .replaceAll("/", "\\")
      .toLowerCase()
      .replace(/^\\\\\?\\unc\\/, "\\\\")
      .replace(/^\\\\\?\\([a-z]:\\)/, "$1");
  return normalize(path).startsWith(`${normalize(root).replace(/\\+$/, "")}\\`);
}

export function childPath(folder: string, leaf: string) {
  const sep = windowsRoot(folder) ? "\\" : "/";
  if (
    !leaf.trim() ||
    leaf === "." ||
    leaf === ".." ||
    leaf.includes("/") ||
    leaf.includes("\0") ||
    (sep === "\\" && /[\\:*?"<>|]/.test(leaf))
  )
    throw Error("Use one name inside the chosen folder.");
  return folder + (folder.endsWith(sep) ? "" : sep) + leaf;
}
