import { Fragment } from "react";

type Segment = { text: string; kind: "same" | "del" | "ins" };

function tokenize(text: string): string[] {
  return text.match(/\S+|\s+/g) ?? [];
}

function fallbackDiff(a: string[], b: string[]): Segment[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  const out: Segment[] = [];
  if (start > 0) out.push({ text: a.slice(0, start).join(""), kind: "same" });
  if (endA >= start) out.push({ text: a.slice(start, endA + 1).join(""), kind: "del" });
  if (endB >= start) out.push({ text: b.slice(start, endB + 1).join(""), kind: "ins" });
  if (endA + 1 < a.length) out.push({ text: a.slice(endA + 1).join(""), kind: "same" });
  return out;
}

export function diffTokens(before: string, after: string): Segment[] {
  if (before === after) return before ? [{ text: before, kind: "same" }] : [];
  if (!before) return [{ text: after, kind: "ins" }];
  if (!after) return [{ text: before, kind: "del" }];
  const a = tokenize(before);
  const b = tokenize(after);
  if (a.length * b.length > 60_000) return fallbackDiff(a, b);
  const rows = a.length + 1;
  const cols = b.length + 1;
  const dp = new Uint16Array(rows * cols);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i * cols + j] =
        a[i] === b[j]
          ? dp[(i + 1) * cols + (j + 1)] + 1
          : Math.max(dp[(i + 1) * cols + j], dp[i * cols + (j + 1)]);
    }
  }
  const raw: Segment[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      raw.push({ text: a[i], kind: "same" });
      i++;
      j++;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
      raw.push({ text: a[i], kind: "del" });
      i++;
    } else {
      raw.push({ text: b[j], kind: "ins" });
      j++;
    }
  }
  while (i < a.length) raw.push({ text: a[i++], kind: "del" });
  while (j < b.length) raw.push({ text: b[j++], kind: "ins" });
  const merged: Segment[] = [];
  for (const seg of raw) {
    const prev = merged.at(-1);
    if (prev && prev.kind === seg.kind) prev.text += seg.text;
    else merged.push({ ...seg });
  }
  return merged;
}

export function InlineDiff({
  before,
  after,
  side,
}: {
  before: string;
  after: string;
  side: "before" | "after";
}) {
  const segments = diffTokens(before, after);
  return (
    <>
      {segments.map((seg, i) => {
        if (side === "before") {
          if (seg.kind === "ins") return null;
          return seg.kind === "del" ? (
            <del key={i} className="diff-del">
              {seg.text}
            </del>
          ) : (
            <Fragment key={i}>{seg.text}</Fragment>
          );
        }
        if (seg.kind === "del") return null;
        return seg.kind === "ins" ? (
          <ins key={i} className="diff-ins">
            {seg.text}
          </ins>
        ) : (
          <Fragment key={i}>{seg.text}</Fragment>
        );
      })}
    </>
  );
}
