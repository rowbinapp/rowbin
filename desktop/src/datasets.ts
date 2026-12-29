import { destination, type JobSource, rpc } from "./bridge";

export function cancelAnalysis(analysisId: string) {
  return rpc("cancelAnalysis", { analysisId });
}

// Pass revision-bound sources and the full SQL or view. Never expand a capped
// result preview into a misleading partial CSV on the client.
export async function exportDataset(
  sources: JobSource[],
  query: string | { search: string; sort?: string; descending?: boolean },
  suggested: string,
  signal: AbortSignal,
) {
  const to = await destination("csv", suggested);
  if (!to || signal.aborted) return;
  const analysisId = crypto.randomUUID();
  const cancel = () => void cancelAnalysis(analysisId).catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const { exported } = await rpc<{ exported: number }>("datasetExport", {
      analysisId,
      sources,
      ...(typeof query === "string" ? { sql: query } : { view: query }),
      to,
    });
    return `Exported ${exported.toLocaleString()} rows to ${to}`;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
