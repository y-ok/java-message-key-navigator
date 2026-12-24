import { isAbsolute } from "node:path";
import * as vscode from "vscode";
import { isYamlFile } from "../definitions/yamlMessages";
import { isMessageFile } from "../workspace/catalog";
import { isMessagePath, isSource } from "../workspace/sourceFiles";
import { section, updateWorkspaceSetting } from "./workspaceSettings";

export const addPropertyKeyCommand = section + ".addPropertyKey";

const setting = "propertyFileGlobs";
export const yamlPattern = "**/*.{yml,yaml}";
const resourceDirectory = "src/main/resources";
const discoveryPattern = `**/${resourceDirectory}/**/*.{properties,yml,yaml}`;
const excludedDirectories = [
  ".git",
  "node_modules",
  "target",
  "build",
  ".gradle",
  "out",
  "dist",
];
const excluded = `**/{${excludedDirectories.join(",")}}/**`;
const dismissed = "messageFiles.dismissed";

/**
 * Returns the property file patterns used by validation and file watchers.
 */
export function getPropertyFileGlobs(): string[] {
  return vscode.workspace.getConfiguration(section).get<string[]>(setting, []);
}

/**
 * Escapes glob characters in a selected workspace path so the path matches the
 * literal file or directory name.
 *
 * @param uri File or directory selected in the workspace.
 */
function literalPath(uri: vscode.Uri): string {
  return vscode.workspace
    .asRelativePath(uri, false)
    .replace(/\\/g, "/")
    .replace(/[\[\]*?{}]/g, (char) => `[${char}]`);
}

/**
 * Searches each module's main resource directory and keeps manually
 * configured patterns selected regardless of their location.
 *
 * @param patterns Current workspace patterns in display order.
 */
async function pickFiles(patterns: string[]) {
  const files = await vscode.workspace.findFiles(discoveryPattern, excluded);
  // Keep properties first because selection order determines key precedence.
  const properties: vscode.Uri[] = [];
  const yaml: vscode.Uri[] = [];
  for (const file of files) {
    (isYamlFile(file.fsPath) ? yaml : properties).push(file);
  }
  const choices = new Map(patterns.map((pattern) => [pattern, true]));
  for (const file of [...properties, ...yaml]) {
    if (!isMessageFile(file)) {
      const path = literalPath(file);
      if (!choices.has(path)) {
        choices.set(path, false);
      }
    }
  }
  if (!choices.size) {
    void vscode.window.showInformationMessage(
      `No .properties, .yml or .yaml files found under ${resourceDirectory}. To add a file elsewhere, right-click it in Explorer and choose Add or Remove Message File.`,
    );
    return;
  }
  const selected = await vscode.window.showQuickPick(
    Array.from(choices, ([label, picked]) => ({ label, picked })),
    {
      placeHolder:
        "Select files and keep desired patterns. OK saves to workspace settings.",
      canPickMany: true,
    },
  );
  return selected?.map((item) => item.label);
}

/**
 * Adds a recursive folder pattern or toggles a file path. Files already covered
 * by a glob must be managed through that pattern.
 *
 * @param patterns Current workspace patterns.
 * @param uri File or directory selected in the workspace.
 * @param folder Whether to include properties files in all subdirectories.
 */
async function editPath(patterns: string[], uri: vscode.Uri, folder: boolean) {
  const root = vscode.workspace.getWorkspaceFolder(uri);
  if (!root) {
    void vscode.window.showWarningMessage(
      "Select a folder or file inside the workspace.",
    );
    return;
  }
  const path = literalPath(uri);
  if (folder) {
    const prefix = root.uri.fsPath === uri.fsPath ? "" : path + "/";
    const properties = prefix + "**/*.properties";
    const yaml = prefix + yamlPattern;
    const matches = await vscode.workspace.findFiles(yaml, excluded, 1);
    // A folder may contain unrelated configuration, so YAML requires opt-in.
    if (matches.some((file) => isYamlFile(file.fsPath))) {
      const selected = await vscode.window.showQuickPick(
        [properties, yaml, prefix + "**/*.{properties,yml,yaml}"],
        { placeHolder: "Select the message file pattern for this folder" },
      );
      return selected ? [...new Set([...patterns, selected])] : undefined;
    }
    return [...new Set([...patterns, properties])];
  }
  if (patterns.includes(path)) {
    return patterns.filter((value) => value !== path);
  }
  if (isMessageFile(uri)) {
    void vscode.window.showInformationMessage(
      "Already included by a pattern. Use Manage Message Files to change it.",
    );
    return;
  }
  return [...patterns, path];
}

/**
 * Updates message file patterns in a single-folder workspace. Discards the
 * selection if the configuration changes while the picker is open.
 *
 * @param action Selection mode requested by the command.
 * @param uri Optional file or directory selected in the Explorer.
 */
async function manage(action: "pick" | "toggle" | "folder", uri?: vscode.Uri) {
  if (vscode.workspace.workspaceFolders?.length !== 1) {
    void vscode.window.showWarningMessage(
      "Open a single workspace folder to select files, or configure propertyFileGlobs manually.",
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
          canSelectFiles: false,
          canSelectFolders: true,
          canSelectMany: false,
          openLabel: "Add Message Folder",
        });
        uri = folders?.[0];
        if (!uri) {
          return;
        }
      }
      next = await editPath(patterns, uri, action === "folder");
    }
    const original = JSON.stringify(patterns);
    if (!next || JSON.stringify(next) === original) {
      return;
    }
    if (JSON.stringify(getPropertyFileGlobs()) !== original) {
      void vscode.window.showWarningMessage(
        "Message file settings changed. Please select again.",
      );
      return;
    }
    await updateWorkspaceSetting(setting, next);
  } catch (error) {
    void vscode.window.showErrorMessage(
      `Could not configure message files: ${error}`,
    );
  }
}

/**
 * Recognizes message files by path even when the editor uses another
 * language mode.
 *
 * @param uri Document URI to check.
 */
export function isPropertiesFile(uri: vscode.Uri): boolean {
  return uri.scheme === "file" && isMessagePath(uri.fsPath);
}

/**
 * Offers setup for source files and discoverable message files only.
 * The workspace returns an absolute path for files outside its folders.
 *
 * @param editor Active editor, if any.
 */
function isSetupEditor(editor: vscode.TextEditor | undefined): boolean {
  const document = editor?.document;
  if (!document) {
    return false;
  }
  if (isSource(document)) {
    return true;
  }
  if (!isPropertiesFile(document.uri)) {
    return false;
  }
  const relative = vscode.workspace
    .asRelativePath(document.uri, false)
    .replace(/\\/g, "/");
  return (
    !isAbsolute(relative) &&
    `/${relative}`.includes(`/${resourceDirectory}/`) &&
    !relative.split("/").some((part) => excludedDirectories.includes(part))
  );
}

/**
 * Registers message file commands and offers setup when a source or message
 * file becomes active in an unconfigured single-folder workspace.
 *
 * @param context Extension context used for subscriptions and workspace state.
 * @param configured Whether message file patterns are already configured.
 * @returns A callback to update the setup prompt when the pattern list changes.
 */
export function registerMessageFiles(
  context: vscode.ExtensionContext,
  configured: boolean,
) {
  context.subscriptions.push(
    vscode.commands.registerCommand(section + ".manageMessageFiles", () =>
      manage("pick"),
    ),
    vscode.commands.registerCommand(section + ".toggleMessageFile", (uri) =>
      manage("toggle", uri),
    ),
    vscode.commands.registerCommand(section + ".addMessageFolder", (uri) =>
      manage("folder", uri),
    ),
  );
  const { workspaceState } = context;
  let pending: vscode.Disposable | undefined;
  let lastPrompt: Thenable<string | undefined> | undefined;

  /**
   * Offers setup once per session until a pattern is configured. Ignore
   * responses to an earlier prompt if the user configured files manually.
   */
  const offerSetup = async () => {
    const select = "Select Files";
    const hide = "Don't Ask Until Configured";
    const prompt = vscode.window.showInformationMessage(
      "Select message files to enable Java message previews and validation.",
      select,
      "Later",
      hide,
    );
    lastPrompt = prompt;
    const choice = await prompt;
    if (prompt !== lastPrompt) {
      return;
    }
    if (choice === select) {
      await manage("pick");
    } else if (choice === hide) {
      await workspaceState.update(dismissed, true);
    }
  };

  const updateSetup = (hasPatterns: boolean) => {
    pending?.dispose();
    pending = undefined;
    if (vscode.workspace.workspaceFolders?.length !== 1) {
      return;
    }
    const hidden = workspaceState.get<boolean>(dismissed);
    if (hasPatterns) {
      lastPrompt = undefined;
      if (hidden) {
        void workspaceState.update(dismissed, undefined);
      }
      return;
    }
    if (hidden || lastPrompt) {
      return;
    }
    if (isSetupEditor(vscode.window.activeTextEditor)) {
      void offerSetup();
      return;
    }
    const listener = vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (!isSetupEditor(editor)) {
        return;
      }
      listener.dispose();
      pending = undefined;
      if (!getPropertyFileGlobs().length) {
        void offerSetup();
      }
    });
    pending = listener;
  };
  context.subscriptions.push({ dispose: () => pending?.dispose() });
  updateSetup(configured);
  return updateSetup;
}
