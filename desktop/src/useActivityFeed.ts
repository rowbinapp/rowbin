import { useEffect, useState } from "react";
import { type JobSummary, type McpCall, rpc } from "./bridge";
import type { Summary } from "./files/changes";
import type { Workbench } from "./workbench";

const pageSize = 100;
export type ActivityFeed = {
  jobs: JobSummary[];
  calls: McpCall[];
  sets: Summary[];
  limit: number;
  more: () => void;
};

// Both the inbox and the side panel render this same snapshot. Only fetch
// activity when a list is visible, including while a detailed job is open.
export function useActivityFeed(wb: Workbench) {
  const history = wb.activityOpen && !wb.jobId && !wb.toolForm;
  const review = wb.projects.page === "inbox" && !wb.active;
  const [feed, set] = useState<ActivityFeed>();
  const [limit, expand] = useState(pageSize);
  const open = wb.activityOpen;
  useEffect(() => {
    if (!open) expand(pageSize);
  }, [open]);
  useEffect(() => {
    if (!history && !review) {
      if (!open) set(undefined);
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        // Take one extra from each stream to detect an earlier page after
        // merging them. Active jobs are never counted against this limit.
        const historyLimit = history ? limit + 1 : 0;
        const [jobs, sets, calls] = await Promise.all([
          rpc<JobSummary[]>("jobs", { historyLimit }),
          rpc<Summary[]>("changes", { action: "list", historyLimit }),
          history ? rpc<McpCall[]>("shareLog", { immediate: true, historyLimit }) : [],
        ]);
        if (!active) return;
        if (
          sets.filter((s) => s.status === "pending").length !== wb.pendingChanges ||
          jobs.filter((j) => j.status === "waiting").length !== wb.waiting ||
          jobs.filter((j) => j.status === "running").length !== wb.running
        )
          await wb.inbox();
        if (active) set({ jobs, calls, sets, limit, more: () => expand(limit + pageSize) });
      } catch (e) {
        if (active) wb.report(e);
      }
      if (active) timer = setTimeout(load, 1900);
    }
    void load();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [wb, open, review, history, limit]);
  return feed;
}
