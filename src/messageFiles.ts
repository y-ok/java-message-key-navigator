import { isMessageFile } from "./utils";
import * as vscode from "vscode";

const section = "java-message-key-navigator";
const setting = "propertyFileGlobs";
const dismissed = "messageFiles.dismissed";

/** Read the same effective patterns used by validation and the file watchers. */
export function getPropertyFileGlobs(): string[] {
  return vscode.workspace.getConfiguration(section).get<string[]>(setting, []) ?? [];
}

/**
 * Escape glob characters in a user-selected path, leaving manual patterns intact.
 * @param uri File or directory in the current workspace.
 */
function literalPath(uri: vscode.Uri): string {
  return vscode.workspace.asRelativePath(uri, false)
    .replace(/\\/g, "/")
    .replace(/[\[\]*?{}]/g, char => `[${char}]`);
}

/**
 * Keep existing patterns in their original order, including temporarily missing files.
 * @param patterns Current settings to preselect.
 */
async function pickFiles(patterns: string[]) {
  const files = await vscode.workspace.findFiles(
    "**/*.properties", "**/{.git,node_modules,target,build,.gradle,out,dist}/**"
  );
  const choices = new Map(patterns.map(pattern => [pattern, true]));
  for (const file of files) {
    if (!isMessageFile(file)) {
      const path = literalPath(file);
      if (!choices.has(path)) {choices.set(path, false);}
    }
  }
  if (!choices.size) {
    void vscode.window.showInformationMessage("No .properties files found in this workspace.");
    return;
  }
  const selected = await vscode.window.showQuickPick(
    Array.from(choices, ([label, picked]) => ({ label, picked })),
    {
      placeHolder: "Select files and keep desired patterns. OK saves to workspace settings.",
      canPickMany: true,
    }
  );
  return selected?.map(item => item.label);
}

/**
 * Add a recursive folder glob or toggle an individual file.
 * @param patterns Original workspace patterns.
 * @param uri File or directory chosen by the user.
 * @param folder True for a recursive directory registration.
 */
function editPath(patterns: string[], uri: vscode.Uri, folder: boolean) {
  const root = vscode.workspace.getWorkspaceFolder(uri);
  if (!root) {
    void vscode.window.showWarningMessage("Select a folder or file inside the workspace.");
    return;
  }
  const path = literalPath(uri);
  if (folder) {
    const prefix = root.uri.fsPath === uri.fsPath ? "" : path + "/";
    return [...new Set([...patterns, prefix + "**/*.properties"])];
  }
  if (patterns.includes(path)) {
    return patterns.filter(value => value !== path);
  }
  if (isMessageFile(uri)) {
    void vscode.window.showInformationMessage(
      "Already included by a pattern. Use Manage Message Files to change it."
    );
    return;
  }
  return [...patterns, path];
}

/**
 * Workspace globs apply to every root. Avoid silently including files in other roots.
 * @param action Requested selection mode.
 * @param uri Optional Explorer selection.
 */
async function manage(action: "pick" | "toggle" | "folder", uri?: vscode.Uri) {
  if (vscode.workspace.workspaceFolders?.length !== 1) {
    void vscode.window.showWarningMessage(
      "Open a single workspace folder to select files, or configure propertyFileGlobs manually."
    );
    return;
  }
  try {
    const patterns = getPropertyFileGlobs();
    let next: string[] | undefined;
    if (action === "pick") {
      next = await pickFiles(patterns);
    } else {
      if (!uri) {
        const folders = await vscode.window.showOpenDialog({
          canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
          openLabel: "Add Message Folder",
        });
        uri = folders?.[0];
        if (!uri) {return;}
      }
      next = editPath(patterns, uri, action === "folder");
    }
    const original = JSON.stringify(patterns);
    if (!next || JSON.stringify(next) === original) {return;}
    if (JSON.stringify(getPropertyFileGlobs()) !== original) {
      void vscode.window.showWarningMessage("Message file settings changed. Please select again.");
      return;
    }
    await vscode.workspace.getConfiguration(section).update(
      setting, next, vscode.ConfigurationTarget.Workspace
    );
  } catch (error) {
    void vscode.window.showErrorMessage(`Could not configure message files: ${error}`);
  }
}

/**
 * Register commands and offer setup once when Java is opened without configuration.
 * @param context Extension lifecycle and workspace-local notification preference.
 * @param configured Whether the workspace already has message patterns.
 */
export function registerMessageFiles(context: vscode.ExtensionContext, configured: boolean) {
  context.subscriptions.push(
    vscode.commands.registerCommand(section + ".manageMessageFiles", () => manage("pick")),
    vscode.commands.registerCommand(section + ".toggleMessageFile", uri => manage("toggle", uri)),
    vscode.commands.registerCommand(section + ".addMessageFolder", uri => manage("folder", uri))
  );
  if (configured || vscode.workspace.workspaceFolders?.length !== 1 ||
      context.workspaceState.get(dismissed)) {return;}

  // Activation may precede the first visible Java editor.
  if (vscode.window.activeTextEditor?.document.languageId === "java") {
    offerSetup(context.workspaceState);
    return;
  }
  const listener = vscode.window.onDidChangeActiveTextEditor(editor => {
    if (editor?.document.languageId !== "java") {return;}
    listener.dispose();
    if (!getPropertyFileGlobs().length) {offerSetup(context.workspaceState);}
  });
  context.subscriptions.push(listener);
}

/**
 * Ask once per session unless the user dismisses setup for this workspace.
 * @param state Workspace-local notification preferences.
 */
function offerSetup(state: vscode.Memento) {
  const select = "Select Files";
  const never = "Don't Show Again";
  void vscode.window.showInformationMessage(
    "Select message files to enable Java message previews and validation.",
    select, "Later", never
  ).then(choice => {
    if (choice === select) {return manage("pick");}
    if (choice === never) {return state.update(dismissed, true);}
  });
}
