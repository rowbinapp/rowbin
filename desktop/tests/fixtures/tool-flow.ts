// Same tool calls through every HTTP and account adapter. The harness
// provides text transport only. Rowbin owns tool execution and review.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { workspace } from "../service";

const prompt = "Run the supplier classification test";
export function toolReply(input: string): string | undefined {
  if (input.includes("Fill these fields:") && input.includes("sample row"))
    return JSON.stringify({ values: { Industry: "Hardware" }, sources: ["Row 2"] });
  if (!input.includes(prompt)) return;
  const steps = input.split("Previous action:").length - 1;
  if (!steps)
    return JSON.stringify({
      action: "rowbin_query",
      sql: "SELECT _row FROM data WHERE Country = 'DE'",
      selectFor: 1,
    });
  if (steps === 1)
    return JSON.stringify({
      action: "rowbin_enrich",
      fields: ["Industry"],
      selectionId: "last",
      source: 1,
    });
  if (steps === 2)
    return JSON.stringify({
      action: "rowbin_query",
      sql: "SELECT COUNT(Industry) FROM data",
      proposalId: "last",
    });
  return "One supplier classified.";
}

export async function verifyToolFlow(w: Awaited<ReturnType<typeof workspace>>, provider: string) {
  const original = "Name,Country,Private\nsample row,DE,never shared\nsecond,UK,never shared\n";
  const file = w.file("supplier.csv", original);
  const pending = await w.run(
    "ask",
    prompt,
    "--provider",
    provider,
    "--file",
    file,
    "--range",
    "A1:B3",
  );
  assert.equal(pending.status, "waiting");
  assert.equal(pending.approval.action.provider, provider);
  assert.deepEqual(pending.approval.action.rowNumbers, [2]);
  await w.run("approve", pending.id, pending.approval.id);
  const job = await w.run("watch", pending.id);
  assert.equal(job.status, "completed");
  assert.deepEqual(job.result.evidence[1].rows, [[1]]);
  assert.equal(job.result.evidence[1].proposalId, job.result.enrichments[0].proposalId);
  assert.equal(job.result.enrichments[0].rows[0].values.Industry, "Hardware");
  assert.equal(readFileSync(file, "utf8"), original);
}
