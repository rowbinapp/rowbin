import { useEffect, useState } from "react";
import { type JobSummary, type McpCall, rpc } from "./bridge";
import type { Workbench } from "./workbench";

const pageSize = 100;
export type ActivityFeed = {
  jobs: JobSummary[];
  calls: McpCall[];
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
  const { waiting, running } = wb;
  useEffect(() => {
    if (!history && !review) {
      set(undefined);
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        // Take one extra from each stream to detect an earlier page after
        // merging them. Active jobs are never counted against this limit.
        const historyLimit = history ? limit + 1 : 0;
        const [jobs, calls] = await Promise.all([
          rpc<JobSummary[]>("jobs", { historyLimit }),
          history ? rpc<McpCall[]>("shareLog", { immediate: true, historyLimit }) : [],
        ]);
        if (!active) return;
        if (
          jobs.filter((j) => j.status === "waiting").length !== waiting ||
          jobs.filter((j) => j.status === "running").length !== running
        )
          await wb.inbox();
        if (active) set({ jobs, calls, limit, more: () => expand(limit + pageSize) });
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
  }, [wb, review, history, waiting, running, limit]);
  return feed;
}
