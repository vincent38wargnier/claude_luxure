import * as vscode from "vscode";

/**
 * "Drop files" strip under the chat: a native tree view that accepts files and
 * folders dragged from the VS Code Explorer and mentions them in the composer.
 *
 * Why a separate strip: since VS Code 1.140 (Electron >= 43.7.0,
 * electron/electron#53750) the browser rejects drags that start in the
 * workbench (Explorer, editor tabs) before they reach a cross-site webview
 * iframe, so the chat itself never sees the drop, Shift or not
 * (microsoft/vscode#339036; fix pending in microsoft/vscode#344153). A tree
 * view is workbench DOM, so Explorer drags still land on it, and VS Code hands
 * every dragged resource to `handleDrop` as `text/uri-list` (Finder drops get
 * real file:// URIs too).
 */
export const DROP_ZONE_VIEW_ID = "claude-luxure.dropZone";

const ROW = "drop";

export function registerDropZone(
  onPaths: (paths: string[]) => void | Promise<void>
): vscode.Disposable {
  const treeDataProvider: vscode.TreeDataProvider<string> = {
    getChildren: (element) => (element ? [] : [ROW]),
    getTreeItem: () => {
      const item = new vscode.TreeItem(
        "Drop files or folders here",
        vscode.TreeItemCollapsibleState.None
      );
      item.description = "→ @mention in chat";
      item.iconPath = new vscode.ThemeIcon("mention");
      item.tooltip =
        "Drag files or folders from the Explorer onto this strip to mention them in the chat. VS Code 1.140+ blocks drops directly on the chat panel.";
      return item;
    },
  };

  const dragAndDropController: vscode.TreeDragAndDropController<string> = {
    dropMimeTypes: ["text/uri-list"],
    dragMimeTypes: [],
    async handleDrop(_target, dataTransfer, token) {
      const raw = await dataTransfer.get("text/uri-list")?.asString();
      if (!raw || token.isCancellationRequested) return;
      const workspacePath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const paths = parseUriList(raw).map((uri) =>
        toChatPath(uri.fsPath, workspacePath)
      );
      if (paths.length > 0) await onPaths(paths);
    },
  };

  return vscode.window.createTreeView(DROP_ZONE_VIEW_ID, {
    treeDataProvider,
    dragAndDropController,
  });
}

/** text/uri-list (RFC 2483): one URI per line, `#` lines are comments. Only
 * filesystem-backed URIs can become chat mentions. */
export function parseUriList(raw: string): vscode.Uri[] {
  const uris: vscode.Uri[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const value = line.trim();
    if (!value || value.startsWith("#")) continue;
    try {
      const uri = vscode.Uri.parse(value, true);
      if (uri.scheme === "file" || uri.scheme === "vscode-remote") {
        uris.push(uri);
      }
    } catch {
      // Malformed line: skip it rather than lose the whole drop.
    }
  }
  return uris;
}

/** Workspace-relative path inside the first folder, absolute otherwise: the
 * same rule as the composer's own drop handler (`toRelativePath` in
 * webview-ui/src/components/chat/imageAttachments.ts), so mentions match. */
export function toChatPath(fsPath: string, workspacePath?: string): string {
  if (!workspacePath) return fsPath;
  const normalized = fsPath.replace(/\\/g, "/");
  const root = workspacePath.replace(/\\/g, "/").replace(/\/$/, "");
  return normalized.startsWith(root + "/")
    ? normalized.slice(root.length + 1)
    : fsPath;
}
