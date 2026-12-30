import { basename, chooseFiles, type FileItem, rpc } from "../bridge";
import type { Share } from "../Connections";
import { parentFolder } from "../platform";
import type { Project } from "../projects/model";
import type { Workbench } from "../workbench";

export type Resource = {
  project?: string;
  paths: string[];
  roots: string[];
  label: string;
  // The project where this selection is visible. A link to a local file
  // gives no authority over the rest of that project, or vice versa.
  context?: string;
};
export type FileStatus = {
  readOnly?: boolean;
  path: string;
  revision: string;
  fileId: string;
  supported: boolean;
  dirty: boolean;
  localVersion?: string;
  conflict: boolean;
  size: number;
};
export type Link = FileItem & { fileId: string; available: boolean };
export type FileDialog =
  | { type: "batch"; action: "move" | "rename"; paths: string[] }
  | { type: "changeset"; id: string }
  | { type: "manage"; item: FileItem }
  | { type: "selection"; resource: Resource }
  | { type: "mkdir"; folder: string }
  | { type: "add"; project: Project; paths: string[]; link?: Link }
  | { type: "setup"; resource: Resource }
  | { type: "task"; resource: Resource; grants: Share[] };

export function selection(paths: string[], context?: string): Resource {
  return {
    paths,
    roots: [...new Set(paths.map(parentFolder))],
    label: paths.length === 1 ? basename(paths[0]) : `${paths.length} files`,
    context,
  };
}
export function projectScope(project: Project): Resource {
  return {
    project: project.id,
    context: project.id,
    paths: [],
    roots: project.roots,
    label: project.name,
  };
}
export class FileTools {
  constructor(readonly wb: Workbench) {}
  dialog?: FileDialog;
  offer?: Resource;
  revision = 0;
  selectionEpoch = 0;
  show = (next?: FileDialog) => {
    this.dialog = next;
    this.wb.notify();
  };
  close = () => this.show();
  suggest = (next?: Resource) => {
    this.offer = next;
    this.wb.notify();
  };
  manage = (item: FileItem) => this.show({ type: "manage", item });
  add = (project: Project) =>
    this.wb.run(async () => {
      const paths = await chooseFiles(true);
      if (paths.length) this.show({ type: "add", project, paths: [...new Set(paths)] });
    });
  async status(path: string) {
    await this.wb.tabs.find((tab) => tab.path === path)?.settle();
    return rpc<FileStatus>("stat", { path, metadataFallback: true });
  }
  async refresh() {
    this.revision++;
    this.wb.notify();
    await Promise.all([this.wb.inbox(), this.wb.updateRecent(), this.wb.projects.refresh(true)]);
  }
}
