// Only imported by the separate native integration build. Exercise the real
// webview, event channel, editor, window lifecycle and Rust service together.
import { EditorView } from "@codemirror/view";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { type Proposal, pack, rpc, type VersionList } from "../src/bridge";
import type { Workbench } from "../src/workbench";

export async function checkNative(workbench: Workbench) {
  const fixture = workbench.recent.find((f) => /\/rowbin-smoke-[\w-]+\/Native\.csv$/.test(f.path));
  let folder = fixture?.path.slice(0, fixture.path.lastIndexOf("/")) ?? "";
  let stage = "Markdown";
  const until = async (check: () => boolean | Promise<boolean>) => {
    const expires = Date.now() + 15_000;
    while (!(await check())) {
      if (Date.now() > expires) throw Error(`${stage} timed out. ${workbench.notice}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  try {
    await until(() => !!workbench.active?.editor);
    const file = workbench.active;
    if (!file?.path.match(/\/rowbin-smoke-[\w-]+\/NativeCheck\.md$/))
      throw Error("Expected temporary test document");
    folder = file.path.slice(0, file.path.lastIndexOf("/"));
    const node = document.querySelector<HTMLElement>(".cm-content");
    const view = node && EditorView.findFromDOM(node);
    if (!view) throw Error("Missing Markdown source editor");
    const recovered = "# Saved\nRecovered on close";
    if (view.state.doc.toString() === recovered && file.meta.dirty) {
      await emit("rowbin-menu", "save");
      await until(() => !file.dirty && !workbench.working);
    } else if (view.state.doc.toString() === "# Native fixture") {
      stage = "Cold deep link";
      await until(() => file.selection.text === "# Native fixture");
      stage = "Queued chart deep link";
      workbench.launch();
      await until(() => !!document.querySelector("dialog[open] .scope-links"));
      let arrived = false;
      const remove = await listen("rowbin-open", () => {
        arrived = true;
      });
      await rpc("create", { path: `${folder}/ready-for-link.txt` });
      await until(() => arrived);
      remove();
      if (!workbench.actions || workbench.chart) throw Error("Incoming link interrupted Actions.");
      workbench.dismissActions();
      stage = "Live chart deep link";
      await until(
        () =>
          !!document.querySelector<HTMLImageElement>('dialog[open] img[alt="Native weekly trend"]')
            ?.naturalWidth,
      );
      if (!document.querySelector(".chart-state")?.textContent?.includes("Version 1"))
        throw Error("Missing saved chart snapshot");
      await rpc("create", { path: `${folder}/opened-live-chart.txt` });
      workbench.openChart();
      await until(() => !document.querySelector("dialog[open]"));
      stage = "MCP actions";
      const grant = await rpc<{ id: string }>("shareSave", { root: folder, client: "custom" });
      view.dispatch({ selection: { anchor: 2, head: 8 } });
      await emit("rowbin-menu", "actions");
      const summarize = () =>
        document.querySelector<HTMLButtonElement>('dialog button[aria-label="Summarize"]');
      await until(() => !!summarize());
      summarize()?.click();
      await until(() => !!document.querySelector(".task-references pre"));
      const text = document.querySelector(".task-references pre")?.textContent ?? "";
      if (
        !text.includes("NativeCheck.md") ||
        text.includes("Native fixture") ||
        text.includes(folder) ||
        !text.includes('"firstCharacter":3') ||
        !text.includes('"lastCharacter":8')
      )
        throw Error("Native task did not capture a relative selection");
      stage = "Action templates";
      const click = (selector: string) => {
        const button = document.querySelector<HTMLButtonElement>(selector);
        if (!button || button.disabled) throw Error(`Missing native control ${selector}`);
        button.click();
      };
      click(".task-form .template-trigger");
      await until(() => !!document.querySelector(".template-choice"));
      click(".template-choice");
      await until(() => !!document.querySelector(".template-apply"));
      if (
        !document
          .querySelector(".template-apply")
          ?.textContent?.includes("Summarize in one sentence.")
      )
        throw Error("Missing template preview");
      click(".template-apply .primary");
      await until(
        () =>
          document.querySelector<HTMLTextAreaElement>("#task-prompt")?.value ===
          "Summarize in one sentence.",
      );
      stage = "Model chooser";
      click(".task-method button:last-child");
      await until(() => !!document.querySelector(".model-trigger"));
      click(".model-trigger");
      await until(() => document.activeElement?.getAttribute("role") === "combobox");
      if (
        !document
          .querySelector(".model-option[aria-selected=true]")
          ?.textContent?.includes("local-base")
      )
        throw Error("Current local model missing");
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      await until(
        () =>
          !document.querySelector(".composer-menu") &&
          !!document.activeElement?.matches(".model-trigger"),
      );
      click(".task-method button:first-child");
      await until(() => !!document.querySelector(".task-references pre"));
      const updated = document.querySelector(".task-references pre")?.textContent ?? "";
      if (
        !updated.includes("Summarize in one sentence.") ||
        !updated.includes('"firstCharacter":3') ||
        updated.includes(folder)
      )
        throw Error("Native model chooser lost the scoped task or leaked its absolute path");
      stage = "MCP revocation";
      await rpc("shareCall", {
        id: grant.id,
        tool: "rowbin_inspect",
        arguments: { path: "NativeCheck.md", range: "1" },
      });
      await rpc("shareRemove", { id: grant.id });
      // Revoked before Copy. This must not write to the Mac pasteboard.
      document.querySelector<HTMLButtonElement>(".copy-task .primary")?.click();
      await until(() => !!document.querySelector(".copy-task [role=alert]"));
      workbench.dismissActions();
      await until(() => !document.querySelector("dialog[open]"));
      stage = "Agent Activity";
      await emit("rowbin-menu", "activity");
      await until(
        () =>
          !!document.querySelector(".mcp-call summary")?.textContent?.includes("rowbin_inspect"),
      );
      if (document.querySelector(".agent-panel textarea"))
        throw Error("Unexpected composer in Agent Activity");
      await emit("rowbin-menu", "activity");
      await until(() => !workbench.activityOpen);
      stage = "Review and undo an MCP change set";
      const { id: share } = await rpc<{ id: string }>("shareSave", {
        root: folder,
        client: "custom",
      });
      const { revision } = await rpc<{ revision: string }>("shareCall", {
        id: share,
        tool: "rowbin_status",
        arguments: { path: "Sort me.txt" },
      });
      const review = await rpc<{ appLink: string; status: string }>("shareCall", {
        id: share,
        tool: "rowbin_propose_changeset",
        arguments: {
          title: "File native report",
          operations: [
            { type: "mkdir", path: "Filed" },
            { type: "move", path: "Sort me.txt", to: "Filed/Report.txt", revision },
          ],
        },
      });
      if (review.status !== "pending") throw Error("Expected a pending local review");
      await workbench.navigateLink(review.appLink);
      const choose = async (label: string) => {
        const find = () =>
          Array.from(document.querySelectorAll<HTMLButtonElement>(".change-foot button")).find(
            (b) => b.textContent?.trim() === label && !b.disabled,
          );
        await until(() => !!find());
        find()?.click();
      };
      await choose("Apply 2 changes");
      await choose("Undo");
      await choose("Undo 1 move");
      await choose("Done");
      await until(() => !document.querySelector("dialog[open]"));
      await rpc("shareRemove", { id: share });
      // Both Office workers must load their own assets under the production
      // CSP, parse the file, re-open a Rust edit and serialize a snapshot.
      for (const [ext, selector, edit] of [
        [
          "docx",
          ".document-frame .paged-editor__page",
          { type: "replaceParagraph", paragraph: 1, value: "Native Word test" },
        ],
        ["xlsx", ".workbook-frame canvas", { type: "setCell", cell: "A1", value: "=6*7" }],
        ["csv", ".csv-grid", { type: "setCell", cell: "B2", value: "14" }],
      ] as const) {
        stage = ext;
        const path = `${folder}/Native.${ext}`;
        await workbench.open([path]);
        const doc = workbench.active;
        if (doc?.path !== path) throw Error(`Failed to open ${ext}. ${workbench.notice}`);
        const ready = () => !!doc.editor && !!document.querySelector(selector);
        await until(ready);
        await workbench.change(doc, [edit]);
        await until(ready);
        await emit("rowbin-menu", "save");
        await until(() => !doc.dirty && !workbench.working);
        if (ext === "csv") {
          stage = "Local version";
          const original = doc.meta.revision;
          const item = await rpc<Proposal>("propose", {
            path,
            revision: original,
            changes: [{ type: "setCell", cell: "B2", value: "91" }],
          });
          await workbench.review(item, "keep");
          await until(() => ready() && !!doc.meta.localVersion);
          await workbench.change(doc, [{ type: "setCell", cell: "B2", value: "106" }]);
          await until(ready);
          await emit("rowbin-menu", "save");
          await until(() => !doc.dirty && !workbench.working);
          if ((await rpc("diskRevision", { path })) !== original)
            throw Error("Native Save replaced the original");
          const list = await rpc<VersionList>("versions", { path });
          const previous = list.versions.find((v) => v.revision === original);
          if (!previous || !list.active) throw Error("Missing local version");
          stage = "Version comparison";
          workbench.showHistory(doc);
          await until(() => !!document.querySelector(".version-table td"));
          await workbench.restore(doc, previous.id);
          await until(
            () => ready() && doc.meta.revision === original && !document.querySelector(".versions"),
          );
          if (!doc.meta.localVersion) throw Error("Restored document lost local save protection");
        }
      }
      stage = "Parquet dataset";
      await workbench.open([`${folder}/Native.parquet`]);
      await until(() => document.querySelectorAll(".dataset-grid tbody tr").length === 80);
      if (
        workbench.active?.meta.engine !== "duckdb" ||
        !workbench.active.meta.readOnly ||
        !document.querySelector(".dataset-grid tbody td")?.textContent?.includes("00001")
      )
        throw Error("Native dataset preview lost file metadata or a leading-zero ID");
      stage = "PDF page";
      await workbench.open([`${folder}/Native.pdf`]);
      const pdf = workbench.active;
      if (pdf?.meta.kind !== "pdf") throw Error(`Failed to open PDF. ${workbench.notice}`);
      await until(
        () =>
          !!document.querySelector<HTMLImageElement>('[data-page="1"] img')?.naturalWidth &&
          !!document
            .querySelector('[data-page="1"] .pdf-text-layer')
            ?.textContent?.includes("Quarterly report"),
      );
      await workbench.saveOcrLanguages("eng,rus");
      stage = "PDF recognition";
      pdf.editor?.goToPage?.(2);
      await until(
        () =>
          !!document
            .querySelector('[data-page="2"] .pdf-text-layer')
            ?.textContent?.includes("Москва"),
      );
      stage = "Local project";
      const project = await rpc<{ id: string }>("project", {
        action: "create",
        name: "Native document review",
        roots: [folder],
      });
      await workbench.projects.navigate(project.id);
      await until(
        () =>
          document
            .querySelector(".project-title")
            ?.textContent?.includes("Native document review") === true,
      );
      stage = "Project index";
      // The isolated test window can be occluded. Normal UI polling pauses
      // when hidden and refreshes on focus, so explicitly refresh it here.
      await until(async () => {
        if (document.hidden) await workbench.projects.refresh();
        const state = workbench.projects.current;
        if (state?.state === "error") throw Error(state.message ?? "Project index failed");
        return document.querySelector(".index-light.ready") !== null;
      });
      const hits = await rpc<{ items: { part: number; method: string }[] }>("project", {
        action: "search",
        project: project.id,
        query: "Москва",
        kind: "pdf",
      });
      if (!hits.items.some((h) => h.part === 2 && h.method === "ocr"))
        throw Error("Missing OCR search evidence");
      stage = "Project overview save";
      workbench.projects.edit([{ id: "native", type: "heading", text: "Document review" }]);
      await workbench.projects.flush();
      stage = "Project register";
      await workbench.projects.navigate(project.id, "register");
      await until(() => !!document.querySelector(".project-table .row-title"));
      stage = "Saved workflow review link";
      await workbench.projects.layout({ fields: [{ id: "note", type: "text", label: "Note" }] });
      const callWorkflow = <T>(action: string, args: Record<string, unknown>) =>
        rpc<T>("project", { project: project.id, action, ...args });
      const { id: workflow } = await callWorkflow<{ id: string }>("workflow_save", {
        definition: { name: "Check PDF", fields: ["note"], kind: "pdf", filter: "Native.pdf" },
      });
      const { preview } = await callWorkflow<{ preview: string }>("workflow_preview", { workflow });
      const { appLink } = await callWorkflow<{ appLink: string }>("workflow_run", {
        workflow,
        preview,
      });
      await workbench.navigateLink(appLink);
      await until(
        () =>
          document
            .querySelector(".workflow-review .workflow-document")
            ?.textContent?.includes("Native.pdf") === true,
      );
      if (!document.querySelector(".workflow-review .primary:disabled"))
        throw Error("Unresolved workflow allowed apply");
      workbench.projects.close();
      stage = "Project overview restore";
      await workbench.projects.navigate(project.id);
      await until(
        () =>
          document.querySelector(".page-heading")?.textContent?.includes("Document review") ===
          true,
      );
      await rpc("project", { action: "remove", project: project.id, confirm: true });
      await workbench.projects.navigate("", "home");
      stage = "Provider catalog";
      const catalog = await rpc<{ providers: unknown[] }>("providerCatalog");
      if (catalog.providers.length < 100) throw Error("Bundled catalog missing");
      stage = "Markdown";
      workbench.select(file);
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "# Saved" } });
      await emit("rowbin-menu", "save");
      await until(() => !file.dirty && !workbench.working);
      view.dispatch({ changes: { from: view.state.doc.length, insert: "\nRecovered on close" } });
    } else throw Error("Unexpected test content");
    await getCurrentWindow().close();
  } catch (error) {
    console.error(error);
    if (folder) {
      const message = [
        stage,
        String(error),
        workbench.notice,
        workbench.question?.body,
        workbench.active?.meta.name,
        document.querySelector("dialog[open]")?.textContent?.slice(0, 200),
        document.visibilityState,
        workbench.projects.current?.state,
        workbench.projects.current?.message,
        document.querySelector(".pdf-status, .rb-failure")?.textContent,
      ]
        .filter(Boolean)
        .join(" · ");
      await rpc("create", {
        path: `${folder}/failure.txt`,
        data: pack(new TextEncoder().encode(message)),
      }).catch(console.error);
    }
    await getCurrentWindow().destroy();
  }
}
