import { type ActionRequest, type Intent, launch } from "./actionScope";
import {
  asError,
  basename,
  bindNative,
  chooseFiles,
  chooseFolder,
  destination,
  type FileItem,
  type Kind,
  kindOf,
  type OpenFile,
  type Proposal,
  pack,
  readable,
  rpc,
  type Settings,
} from "./bridge";
import type { ChartRequest, ChartSummary } from "./charts";
import { copyLink, navigateLink } from "./deepLinks";
import { FileTools, selection } from "./files/model";
import { ProjectSpace } from "./projects/model";
import { Session } from "./session";
import { fullWorkspace, type WorkspaceFeatures } from "./workspaceFeatures";

export type ReviewAction = "reject" | "keep" | "copy" | "replace";
export type Page =
  | "features"
  | "setup"
  | "access"
  | "providers"
  | "ocr"
  | "servers"
  | "commands"
  | "templates";
function copyName(path: string) {
  return path.replace(/(\.[^./]+)$/, " - copy$1");
}
interface Decision {
  title: string;
  body: string;
  choices: string[];
  complete: (answer: string) => void;
}
export class Workbench {
  private revision = 0;
  private listeners = new Set<() => void>();
  private noticeTimer?: ReturnType<typeof setTimeout>;
  private checking = false;
  private loading: Promise<void> = Promise.resolve();
  readonly tabs: Session[] = [];
  readonly projects = new ProjectSpace(this);
  readonly fileTools = new FileTools(this);
  private questions: Decision[] = [];
  active: Session | null = null;
  recent: FileItem[] = [];
  directory = "";
  files: FileItem[] = [];
  settings?: Settings;
  initializing = true;
  setupStep?: "workspace" | "agents";
  // Verification is local to this session and to the exact permissions reviewed.
  readonly verifiedShares = new Map<string, string>();
  preferences?: Page;
  get workspace() {
    const saved = this.settings?.workspaceFeatures;
    return saved?.onboarded ? saved : fullWorkspace;
  }
  get features() {
    return this.workspace.tools;
  }
  private featureRevision = 0;
  private historyLimitRevision = 0;
  async saveCopyOnAdd(value: boolean) {
    const saved = await rpc<boolean>("setSettings", { name: "copyOnAdd", value });
    if (this.settings) this.settings = { ...this.settings, copyOnAdd: saved };
    this.notify();
  }
  async saveVersionHistoryLimit(value: number, previous: number) {
    try {
      const { limit } = await rpc<{ limit: number }>("setSettings", {
        name: "versionHistoryLimit",
        value,
        previous,
      });
      this.historyLimitRevision++;
      if (this.settings) this.settings = { ...this.settings, versionHistoryLimit: limit };
      this.notify();
    } catch (e) {
      // The local CLI can change the limit while Settings is open.
      await this.setup().catch(this.report);
      throw e;
    }
  }
  async saveOcrLanguages(value: string | null) {
    const saved = await rpc<string>("setSettings", { name: "ocrLanguages", value });
    if (this.settings) {
      this.settings = { ...this.settings, ocrLanguages: saved };
      this.notify();
    }
    return saved;
  }
  async saveFeatures(value: WorkspaceFeatures, continueSetup = false) {
    if (!this.settings) throw Error("Wait for workspace settings to load.");
    const saved = await rpc<WorkspaceFeatures>("setSettings", { name: "workspaceFeatures", value });
    this.featureRevision++;
    this.setupStep = continueSetup ? "agents" : undefined;
    this.settings = { ...this.settings, workspaceFeatures: saved };
    if (!saved.tools.register && this.projects.page === "register") {
      this.projects.page = "documents";
      this.projects.view = "all";
      this.projects.registerOptions = {};
    }
    this.notify();
  }
  history?: Session;
  private narrow = window.matchMedia("(max-width: 1080px)");
  get explorerVisible() {
    return this.sidebar && !(this.activityOpen && this.narrow.matches);
  }
  sidebar = localStorage.getItem("sidebar") !== "false";
  actions?: ActionRequest;
  linkedReview?: Proposal;
  closeReview = () => {
    this.linkedReview = undefined;
    this.notify();
  };
  calculation?: import("./Calculation").CalculationRequest;
  showCalculation = (request?: import("./Calculation").CalculationRequest) => {
    this.calculation = request;
    this.notify();
  };
  chart?: ChartRequest;
  chartSerial = 0;
  openChart = (next?: ChartRequest) => {
    this.chart = next;
    this.chartSerial++;
    this.notify();
  };
  drafts: ChartSummary[] = [];
  hasSavedCharts = false;
  copyLink = (target: Record<string, unknown>) => this.run(() => copyLink(this, target));
  navigateLink = (url: string) => this.run(() => navigateLink(this, url));
  private incoming = Promise.resolve();
  // A lazy-loaded dialog may not have mounted yet. Conversely, React can
  // unmount a dialog before its close event reaches the document.
  private waitForDialogs() {
    const busy = () =>
      this.actions ||
      this.calculation ||
      this.chart ||
      this.question ||
      this.linkedReview ||
      this.preferences ||
      this.history ||
      this.menu ||
      this.fileTools.dialog ||
      this.projects.modal ||
      this.projects.evidence ||
      document.querySelector("dialog[open]");
    if (!busy()) return;
    return new Promise<void>((done) => {
      const check = () => {
        if (busy()) return;
        observer.disconnect();
        unsubscribe();
        done();
      };
      const observer = new MutationObserver(check);
      const unsubscribe = this.subscribe(check);
      observer.observe(document.body, {
        childList: true,
        attributes: true,
        attributeFilter: ["open"],
        subtree: true,
      });
    });
  }
  private handleOpen = (items: string[]) => {
    this.incoming = this.incoming
      .then(async () => {
        for (const item of items) {
          if (item.startsWith("rowbin://")) {
            // Preserve an in-progress edit, task or review while macOS opens another link.
            await this.waitForDialogs();
            await this.navigateLink(item);
          } else await this.open([item]);
        }
      })
      .catch(this.report);
  };

  launch = (intent?: Intent, prompt?: string) => launch(this, intent, prompt);
  dismissActions = () => {
    this.actions = undefined;
    this.notify();
  };
  activityOpen = localStorage.getItem("activityOpen") === "true";
  jobId?: string;
  toolForm = false;
  running = 0;
  openTools = () =>
    this.run(async () => {
      await this.setup();
      this.openActivity(undefined, true);
    });
  openActivity = (id?: string, tools = false) => {
    this.jobId = id;
    this.toolForm = tools;
    this.activityOpen = true;
    localStorage.setItem("activityOpen", "true");
    this.notify();
  };
  toggleActivity = () => {
    this.activityOpen = !this.activityOpen;
    localStorage.setItem("activityOpen", String(this.activityOpen));
    this.notify();
  };
  width = Number(localStorage.getItem("width")) || 358;
  notice = "";
  error = false;
  menu = false;
  pending: Proposal[] = [];
  waiting = 0;
  pendingChanges = 0;
  get reviewCount() {
    return this.pending.length + this.waiting + this.drafts.length + this.pendingChanges;
  }
  working = 0;
  get question() {
    return this.questions[0];
  }
  snapshot = () => this.revision;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  notify = () => {
    this.revision++;
    for (const fn of this.listeners) fn();
  };
  say = (message: string, error = false) => {
    this.notice = message;
    this.error = error;
    clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(
      () => {
        this.notice = "";
        this.notify();
      },
      error ? 11000 : 3300,
    );
    this.notify();
  };
  report = (e: unknown) => this.say(asError(e), true);
  run = async (work: () => Promise<unknown>) => {
    this.working++;
    this.notify();
    try {
      await work();
    } catch (e) {
      this.report(e);
    } finally {
      this.working--;
      this.notify();
    }
  };
  decide = (title: string, body: string, choices: string[]) =>
    new Promise<string>((resolve) => {
      this.questions.push({
        title,
        body,
        choices,
        complete: (answer) => {
          this.questions.shift();
          this.notify();
          resolve(answer);
        },
      });
      this.notify();
    });
  setup = async () => {
    const revision = this.featureRevision;
    const historyRevision = this.historyLimitRevision;
    const [recent, settings] = await Promise.all([
      rpc<FileItem[]>("recent"),
      rpc<Settings>("settings"),
    ]);
    this.recent = recent;
    if (revision !== this.featureRevision && this.settings)
      settings.workspaceFeatures = this.settings.workspaceFeatures;
    if (historyRevision !== this.historyLimitRevision && this.settings)
      settings.versionHistoryLimit = this.settings.versionHistoryLimit;
    this.settings = settings;
    this.notify();
  };
  private persistSession() {
    if (import.meta.env.MODE === "desktop_native_test") return;
    try {
      const payload = {
        tabs: this.tabs.map((t) => t.path),
        fileIds: Object.fromEntries(
          this.tabs.filter((t) => t.meta.fileId).map((t) => [t.path, t.meta.fileId]),
        ),
        active: this.active?.path ?? "",
        directory: this.directory,
      };
      localStorage.setItem("rowbinSession", JSON.stringify(payload));
    } catch {
      // Ignore storage quota or private mode restrictions.
    }
  }
  private async restoreSession() {
    if (import.meta.env.MODE === "desktop_native_test" || this.tabs.length > 0) return;
    let saved: {
      tabs?: string[];
      active?: string;
      fileIds?: Record<string, string>;
      directory?: string;
    } | null = null;
    try {
      const raw = localStorage.getItem("rowbinSession");
      if (raw) saved = JSON.parse(raw);
    } catch {
      return;
    }
    if (!saved) return;
    if (typeof saved.directory === "string" && saved.directory) {
      try {
        const files = await rpc<FileItem[]>("list", { path: saved.directory });
        this.directory = saved.directory;
        this.files = files;
        this.notify();
      } catch {
        // Folder may have been moved or removed since last run.
      }
    }
    const paths = Array.isArray(saved.tabs) ? saved.tabs : [];
    let active = saved.active;
    for (const path of paths) {
      if (typeof path !== "string" || !path) continue;
      if (this.tabs.some((t) => t.path === path)) continue;
      try {
        const id = saved.fileIds?.[path];
        const file = await rpc<OpenFile>("open", {
          path,
          fileId: typeof id === "string" ? id : undefined,
        });
        if (saved.active === path) active = file.path;
        this.attach(file);
      } catch {
        // Skip files that are no longer available without interrupting startup.
      }
    }
    if (active) {
      const match = this.tabs.find((t) => t.path === active);
      if (match) this.select(match);
    }
    this.persistSession();
  }
  async connect() {
    await this.run(this.setup);
    if (this.settings) await this.restoreSession();
    this.initializing = false;
    this.notify();
    const stop = await bindNative(
      this.handleOpen,
      async () => {
        try {
          await this.projects.flush();
          for (const tab of this.tabs) await tab.settle();
          return true;
        } catch (e) {
          this.report(e);
          return false;
        }
      },
      (name) => {
        if (document.querySelector("dialog[open]")) return;
        switch (name) {
          case "settings":
            this.configure("providers");
            break;
          case "new":
            this.menu = true;
            this.notify();
            break;
          case "open":
            void this.openFiles();
            break;
          case "folder":
            void this.run(() => this.folder());
            break;
          case "save":
            if (this.projects.active) void this.run(this.projects.flush);
            else void this.save();
            break;
          case "save-as":
            void this.save(this.active, true);
            break;
          case "close-tab":
            if (this.active) void this.close(this.active);
            break;
          case "explorer":
            this.toggleSide();
            break;
          case "actions":
            this.launch();
            break;
          case "activity":
            this.toggleActivity();
            break;
        }
      },
    );
    const focus = () => void this.refresh(true);
    window.addEventListener("focus", focus);
    this.narrow.addEventListener("change", this.notify);
    const check = setInterval(() => {
      if (!document.hidden) void this.refresh();
    }, 3500);
    void this.refresh();
    return () => {
      stop();
      clearInterval(check);
      window.removeEventListener("focus", focus);
      this.narrow.removeEventListener("change", this.notify);
    };
  }
  private async refresh(all = false) {
    if (this.checking || this.working || this.question) return;
    this.checking = true;
    try {
      if (all) await this.setup();
      await Promise.all([this.inbox(), this.projects.refresh(), this.updateRecent()]);
      for (const doc of this.tabs) {
        if ((all || doc === this.active) && (all || doc.meta.size < 8 * 1024 * 1024)) {
          try {
            await doc.refresh();
          } catch (e) {
            doc.readError = asError(e);
            this.notify();
          }
        }
      }
    } catch (e) {
      this.report(e);
    } finally {
      this.checking = false;
    }
  }
  private moveCursor?: number;
  private fileCursor?: number;
  async inbox() {
    const {
      waiting,
      changeSets = 0,
      pending,
      charts = [],
      hasSavedCharts = false,
      moves,
      moveCursor,
      fileCursor,
      changes,
      running = 0,
    } = await rpc<{
      waiting: number;
      changeSets?: number;
      running?: number;
      pending: string[];
      charts?: ChartSummary[];
      hasSavedCharts?: boolean;
      moves: { from: string; to: string; revision: string; fileId?: string }[];
      moveCursor: number;
      fileCursor: number;
      changes: { action: string; fileId: string }[];
    }>("inbox", { afterMove: this.moveCursor, afterFile: this.fileCursor });
    if (fileCursor > (this.fileCursor ?? -1)) {
      this.fileCursor = fileCursor;
      if (changes.length) {
        this.fileTools.revision++;
        this.notify();
      }
    }
    if (moveCursor > (this.moveCursor ?? -1)) {
      this.moveCursor = moveCursor;
      for (const move of moves) {
        const doc = this.tabs.find(
          (t) =>
            t.path === move.from &&
            (!move.fileId || !t.meta.fileId || t.meta.fileId === move.fileId),
        );
        if (!doc) continue;
        if (
          doc.version !== doc.written ||
          doc.meta.revision !== move.revision ||
          this.tabs.some((t) => t.path === move.to)
        ) {
          doc.notice = "This file moved. Save a copy to keep your changes.";
        } else {
          doc.meta = {
            ...doc.meta,
            path: move.to,
            name: basename(move.to),
          };
          doc.notice = "File moved. This tab now follows the new location.";
          this.persistSession();
        }
        this.notify();
      }
    }
    const changed =
      pending.length !== this.pending.length || pending.some((id, i) => this.pending[i]?.id !== id);
    if (changed) this.pending = await rpc<Proposal[]>("proposals");
    const chartChange =
      hasSavedCharts !== this.hasSavedCharts ||
      charts.length !== this.drafts.length ||
      charts.some((c, i) => c.id !== this.drafts[i]?.id || c.version !== this.drafts[i]?.version);
    if (chartChange) {
      this.hasSavedCharts = hasSavedCharts;
      this.drafts = charts;
    }
    if (
      changed ||
      chartChange ||
      this.waiting !== waiting ||
      this.running !== running ||
      this.pendingChanges !== changeSets
    ) {
      this.pendingChanges = changeSets;
      this.running = running;
      this.waiting = waiting;
      this.notify();
    }
  }
  select = (doc: Session | null) => {
    if (this.active && this.active !== doc) void this.active.flush().catch(this.report);
    this.menu = false;
    if (doc && this.projects.draft) void this.projects.flush().catch(this.report);
    this.active = doc;
    this.persistSession();
    this.notify();
    if (doc) void doc.refresh().catch(this.report);
  };
  toggleSide = () => {
    this.sidebar = !this.explorerVisible;
    if (this.sidebar && this.activityOpen && this.narrow.matches) this.toggleActivity();
    localStorage.setItem("sidebar", String(this.sidebar));
    this.notify();
  };
  configure = (page?: Page) => {
    this.preferences = page;
    this.notify();
  };
  open = (paths: string[]) => {
    if (!paths.length) return;
    this.loading = this.loading.then(() =>
      this.run(async () => {
        const other = new Set<string>();
        for (const path of paths) {
          try {
            const existing = this.tabs.find((t) => t.path === path);
            if (existing) {
              this.select(existing);
              continue;
            }
            if (!readable(path)) {
              const meta = await this.fileTools.status(path);
              other.add(meta.path);
              continue;
            }
            const file = await rpc<OpenFile>("open", { path });
            this.attach(file);
          } catch (e) {
            try {
              await this.folder(path);
            } catch {
              this.report(e);
            }
          }
        }
        if (other.size === 1) {
          this.fileTools.manage({ path: [...other][0], supported: false });
        } else if (other.size) {
          this.fileTools.show({ type: "selection", resource: selection([...other]) });
        }
        await this.updateRecent();
      }),
    );
    return this.loading;
  };
  attach(file: OpenFile) {
    const existing = this.tabs.find((t) => t.path === file.path);
    if (existing) {
      this.select(existing);
      return;
    }
    const doc = new Session(file, this.notify);
    this.tabs.push(doc);
    this.active = doc;
    this.menu = false;
    this.persistSession();
    this.notify();
    if (doc.meta.dirty) this.say(`Recovered the draft of ${doc.meta.name}`);
  }
  openFiles = () => this.run(async () => this.open(await chooseFiles(true)));
  folder = async (path?: string) => {
    const dir = path ?? (await chooseFolder());
    if (!dir) return;
    const files = await rpc<FileItem[]>("list", { path: dir });
    this.directory = dir;
    this.files = files;
    this.persistSession();
    if (!this.explorerVisible) this.toggleSide();
    this.notify();
  };
  private sameFiles(a: FileItem[], b: FileItem[]) {
    return (
      a.length === b.length &&
      a.every(
        (item, i) =>
          item.path === b[i]?.path &&
          !!item.folder === !!b[i]?.folder &&
          !!item.dirty === !!b[i]?.dirty &&
          (item.localVersion ?? null) === (b[i]?.localVersion ?? null),
      )
    );
  }
  async updateRecent() {
    let changed = false;
    const recent = await rpc<FileItem[]>("recent");
    if (!this.sameFiles(this.recent, recent)) {
      this.recent = recent;
      changed = true;
    }
    if (this.directory) {
      try {
        const files = await rpc<FileItem[]>("list", { path: this.directory });
        if (!this.sameFiles(this.files, files)) {
          this.files = files;
          changed = true;
        }
      } catch {
        this.directory = "";
        this.files = [];
        this.persistSession();
        changed = true;
      }
    }
    if (changed) this.notify();
  }
  clearFolder = () => {
    this.directory = "";
    this.files = [];
    this.persistSession();
    this.notify();
  };
  async followMove(from: string, to: string, revision: string) {
    const doc = this.tabs.find((t) => t.path === from);
    if (doc && doc.meta.revision === revision && doc.written === doc.version) {
      doc.meta = { ...doc.meta, path: to, name: basename(to) };
      this.persistSession();
    }
    if (this.fileTools.offer?.paths.includes(from)) this.fileTools.suggest();
    await this.fileTools.refresh();
  }
  private async target(path: string) {
    if (this.tabs.some((t) => t.path === path))
      throw Error("This file is already open. Choose another name.");
    const expected = await rpc<string>("diskRevision", { path });
    if (
      expected &&
      (await this.decide(`Replace ${basename(path)}?`, path, ["Cancel", "Replace"])) !== "Replace"
    )
      return null;
    return expected;
  }
  create = (kind: Kind, bytes?: Uint8Array, suggested = `Untitled.${kind}`) =>
    this.run(async () => {
      this.menu = false;
      this.notify();
      const path = await destination(kind, suggested);
      if (!path) return;
      const expected = await this.target(path);
      if (expected === null) return;
      this.attach(
        await rpc<OpenFile>("create", { path, expected, data: bytes ? pack(bytes) : undefined }),
      );
      this.fileTools.suggest(selection([path]));
      await this.updateRecent();
    });
  save = (doc = this.active, as = false) =>
    this.run(async () => {
      if (!doc) return;
      if (doc.meta.engine === "duckdb") {
        if (!doc.editor?.exportDataset) throw Error("Wait for the dataset to finish loading.");
        await doc.editor.exportDataset();
        return;
      }
      if (doc.meta.kind === "pdf") {
        if (!doc.editor?.exportPdf) throw Error("Wait for the PDF reader to open.");
        doc.editor.exportPdf();
        return;
      }
      this.notice = "";
      clearTimeout(this.noticeTimer);
      this.notify();
      const dest = as
        ? await destination(doc.meta.kind, doc.meta.localVersion ? copyName(doc.path) : doc.path)
        : undefined;
      if (dest === null) return;
      if (dest === doc.path && doc.meta.localVersion)
        throw Error("Choose a different file or use Replace original in the local version banner.");
      if (dest && dest !== doc.path) {
        const expected = await this.target(dest);
        if (expected === null) return;
        await doc.save(dest, expected);
        this.persistSession();
        this.fileTools.suggest(selection([doc.path]));
      } else await doc.save();
      await this.updateRecent();
      this.say(
        doc.meta.localVersion
          ? `Saved ${doc.meta.name} locally. Original unchanged.`
          : `Saved ${doc.meta.name}`,
      );
    });
  private async discard(doc: Session) {
    clearTimeout(doc.timer);
    await doc.pending.catch(() => {});
    await rpc("discard", { path: doc.path, fileId: doc.meta.fileId, revision: doc.meta.revision });
  }
  close = (doc: Session) =>
    this.run(async () => {
      // Editors can commit pending input when they snapshot, even when no
      // change event has reached React yet.
      if (!doc.dirty) await doc.settle();
      if (doc.dirty) {
        const action = await this.decide(
          `Close ${doc.meta.name}?`,
          doc.meta.localVersion
            ? "Save changes as a local version or keep the draft on this computer. Your original stays unchanged."
            : "Save changes to the original file or keep the draft on this computer for later.",
          ["Cancel", "Discard", "Keep draft", "Save"],
        );
        if (action === "Cancel") return;
        if (action === "Discard") await this.discard(doc);
        if (action === "Keep draft") await doc.settle();
        if (action === "Save") await doc.save();
      }
      const index = this.tabs.indexOf(doc);
      if (index < 0) return;
      this.tabs.splice(index, 1);
      const offer = this.fileTools.offer;
      if (offer && !offer.context && offer.paths.includes(doc.path))
        this.fileTools.offer = undefined;
      doc.dispose();
      if (this.active === doc) this.active = this.tabs[index] ?? this.tabs.at(-1) ?? null;
      this.persistSession();
      this.notify();
      await this.updateRecent();
    });
  reload = (doc: Session) =>
    this.run(async () => {
      if (
        (doc.dirty || doc.meta.localVersion) &&
        (await this.decide(
          "Reload from disk?",
          doc.meta.localVersion
            ? "This will discard unsaved edits and switch back to the original. Your saved local versions will stay in history. Future saves will update the original."
            : "This will discard your unsaved edits.",
          ["Cancel", "Reload"],
        )) !== "Reload"
      )
        return;
      clearTimeout(doc.timer);
      await doc.pending.catch(() => {});
      const file = await rpc<OpenFile>("reload", {
        path: doc.path,
        fileId: doc.meta.fileId,
        revision: doc.meta.revision,
      });
      doc.replace(file);
      if (file.dirty) this.say("Loaded the newer working copy from another editor.");
    });
  change = async (doc: Session, changes: unknown[]) => {
    await doc.settle();
    const current = doc.version;
    const result = await rpc<OpenFile>("edit", {
      path: doc.path,
      fileId: doc.meta.fileId,
      revision: doc.meta.revision,
      changes,
    });
    if (doc.version !== current)
      throw Error("The document changed while applying the edit. Save a copy before reloading.");
    doc.replace(result);
  };
  showHistory = (doc?: Session) => {
    this.history = doc;
    this.notify();
  };
  private confirmReplacement = async (path: string) =>
    (await this.decide(
      `Replace ${basename(path)}?`,
      `Rowbin will update ${path} and keep the previous file in version history. Future saves will write to the original.`,
      ["Cancel", "Replace original"],
    )) === "Replace original";

  replaceOriginal = async (doc: Session) => {
    const { revision, localVersion, path } = doc.meta;
    if (!localVersion || !(await this.confirmReplacement(path))) return false;
    if (
      doc.path !== path ||
      doc.meta.revision !== revision ||
      doc.meta.localVersion !== localVersion
    )
      throw Error("The document changed. Check the latest version before replacing the original.");
    await doc.save(undefined, undefined, true);
    this.showHistory();
    await this.updateRecent();
    this.say(`Replaced ${doc.meta.name}. Previous file kept in history.`);
    return true;
  };
  restore = async (doc: Session, version: string) => {
    await doc.settle();
    await rpc("restoreVersion", {
      path: doc.path,
      fileId: doc.meta.fileId,
      revision: doc.meta.revision,
      localVersion: doc.meta.localVersion,
      version,
    });
    await doc.refresh();
    this.showHistory();
    await this.updateRecent();
    this.say("Restored as a new local version. Original unchanged.");
  };
  review = async (item: Proposal, action: ReviewAction) => {
    const doc = this.tabs.find((t) => t.path === item.path);
    let to: string | undefined;
    if (action === "copy") {
      const suggested = copyName(item.path);
      const selected = await destination(kindOf(item.path), suggested);
      if (!selected) return false;
      if (
        selected === item.path ||
        this.tabs.some((t) => t.path === selected) ||
        (await rpc<string>("diskRevision", { path: selected }))
      )
        throw Error("Choose a new file name for the copy.");
      to = selected;
    }
    if (action === "replace" && !(await this.confirmReplacement(item.path))) return false;
    if (action !== "reject" && doc) await doc.settle();
    const result = await rpc<{ path: string }>(action === "reject" ? "reject" : "apply", {
      id: item.id,
      save: action === "replace",
      to,
    });
    this.pending = this.pending.filter((p) => p.id !== item.id);
    this.notify();
    if (action !== "reject") {
      if (doc && !to) {
        await doc.refresh();
        this.select(doc);
        await this.updateRecent();
      } else await this.open([result.path]);
      this.say(
        action === "copy"
          ? `Saved a copy as ${basename(result.path)}.`
          : action === "replace"
            ? "Replaced the original. Previous file kept in history."
            : "Kept as a new local version. Original unchanged.",
      );
    }
    return true;
  };
}
