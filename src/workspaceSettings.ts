import {
  createScanner,
  Node,
  ParseError,
  parseTree,
  SyntaxKind,
} from "jsonc-parser";
import { existsSync } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

export const section = "java-message-key-navigator";
type Setting =
  | "enableUnusedKeyWarnings"
  | "ignoredUnusedKeys"
  | "propertyFileGlobs";

/**
 * Keeps each setting's original text, including leading comments and any
 * end-of-line comment after the comma. Only this extension's settings move.
 *
 * @param text Original JSON with comments.
 * @param object Settings object in the document.
 * @param key Fully qualified setting name to insert.
 * @param value Serialized setting value.
 */
function insertSetting(text: string, object: Node, key: string, value: string) {
  const start = object.offset + 1;
  const end = object.offset + object.length - 1;
  const scanner = createScanner(text, true);
  let cursor = start;
  let trailingComma = false;
  const entries = object.children!.map((property) => {
    const name: string = property.children![0].value;
    const after = property.offset + property.length;
    scanner.setPosition(after);
    trailingComma = scanner.scan() === SyntaxKind.CommaToken;
    const body = text.slice(
      cursor,
      trailingComma ? scanner.getTokenOffset() : after,
    );
    cursor = trailingComma ? scanner.getPosition() : after;
    // Inline comments belong to this key. Comments on later lines introduce the next one.
    const [inline, lineComment] =
      /^(?:[ \t]*\/\*[\s\S]*?\*\/)*([ \t]*\/\/[^\r\n]*)?/.exec(
        text.slice(cursor),
      )!;
    cursor += inline.length;
    return { name, body, inline, lineComment };
  });
  const indent = /(?:\r\n?|\n)[ \t]*/.exec(text.slice(start, end))?.[0] ?? "";
  const group = key.split(".")[0];
  const own = [
    {
      name: key,
      body: indent + JSON.stringify(key) + ": " + value,
      inline: "",
      lineComment: "",
    },
  ];
  const ordered: typeof entries = [];
  for (const entry of entries) {
    const list = entry.name.startsWith(group + ".") ? own : ordered;
    list.push(entry);
  }
  own.sort((a, b) => a.name.localeCompare(b.name, "en"));
  // Compare namespaces so that java.* precedes java-message-key-navigator.*.
  const index = ordered.findIndex(
    ({ name }) => name.split(".")[0].toLowerCase() > group,
  );
  ordered.splice(index < 0 ? ordered.length : index, 0, ...own);
  let content = "";
  for (const [i, entry] of ordered.entries()) {
    const next = ordered[i + 1];
    content += entry.body + (next || trailingComma ? "," : "") + entry.inline;
    // Moving a comment must never comment out the next key or the closing brace.
    if (
      entry.lineComment &&
      !/^[ \t]*[\r\n]/.test(next?.body ?? text.slice(cursor))
    ) {
      content += indent;
    }
  }
  return { offset: start, length: cursor - start, content };
}

/**
 * Resolves a single JSONC property. With duplicate names the first value
 * in the syntax tree may differ from the effective VS Code setting.
 *
 * @param object Object containing the setting.
 * @param key Exact property name.
 */
function settingValue(object: Node, key: string) {
  const matches = object.children!.filter(
    (entry) => entry.children![0].value === key,
  );
  if (matches.length > 1) {
    throw new Error(
      `Remove duplicate entries for "${key}" in workspace settings first.`,
    );
  }
  return matches[0]?.children![1];
}

/**
 * Computes a workspace edit without reserializing unrelated JSONC values.
 *
 * @param text Current settings document.
 * @param nested Whether the settings belong to a saved workspace file.
 * @param key Fully qualified setting name.
 * @param value New workspace value.
 */
function settingEdit(
  text: string,
  nested: boolean,
  key: string,
  value: boolean | string[],
) {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, {
    allowTrailingComma: true,
    allowEmptyContent: true,
  });
  if (errors.length || (root && root.type !== "object")) {
    throw new Error("Fix the workspace settings JSON before saving.");
  }
  const settings = nested && root ? settingValue(root, "settings") : root;
  if (settings && settings.type !== "object") {
    throw new Error("Workspace settings must be an object.");
  }
  if (!root) {
    const initial = { [key]: value };
    const content = JSON.stringify(
      nested ? { settings: initial } : initial,
      null,
      2,
    );
    return {
      offset: text.length,
      length: 0,
      content: (text ? "\n" : "") + content,
    };
  }
  if (!settings) {
    return insertSetting(
      text,
      root,
      "settings",
      JSON.stringify({ [key]: value }),
    );
  }
  const existing = settingValue(settings, key);
  if (existing) {
    return {
      offset: existing.offset,
      length: existing.length,
      content: JSON.stringify(value),
    };
  }
  return insertSetting(text, settings, key, JSON.stringify(value));
}

/**
 * Adds settings in namespace order. A window with an outdated settings
 * registry can still persist a choice through the workspace document.
 *
 * @param name Extension setting to update.
 * @param value New workspace value.
 */
export async function updateWorkspaceSetting(
  name: Setting,
  value: boolean | string[],
) {
  const workspace = vscode.workspace as typeof vscode.workspace & {
    workspaceFile?: vscode.Uri;
  };
  const { workspaceFile, workspaceFolders } = workspace;
  const folder =
    workspaceFolders?.length === 1 ? workspaceFolders[0].uri : undefined;
  const key = section + "." + name;
  let uri = workspaceFile;
  if (!uri && folder?.scheme === "file") {
    const file = path.join(folder.fsPath, ".vscode", "settings.json");
    uri = vscode.Uri.file(file);
    if (!existsSync(file)) {
      // Let VS Code create the directory and notify settings watchers immediately.
      const edit = new vscode.WorkspaceEdit();
      const options = {
        overwrite: false,
        contents: Buffer.from(JSON.stringify({ [key]: value }, null, 2) + "\n"),
      };
      edit.createFile(uri, options);
      if (!(await workspace.applyEdit(edit))) {
        throw new Error("Could not create the workspace settings file.");
      }
      return;
    }
  }
  if (!uri || uri.scheme === "untitled") {
    return workspace
      .getConfiguration(section)
      .update(name, value, vscode.ConfigurationTarget.Workspace);
  }
  const document = await workspace.openTextDocument(uri);
  if (document.isDirty) {
    throw new Error(
      "Save your pending workspace settings changes and try again.",
    );
  }
  const { offset, length, content } = settingEdit(
    document.getText(),
    !!workspaceFile,
    key,
    value,
  );
  const edit = new vscode.WorkspaceEdit();
  edit.replace(
    uri,
    new vscode.Range(
      document.positionAt(offset),
      document.positionAt(offset + length),
    ),
    content,
  );
  if (!(await workspace.applyEdit(edit)) || !(await document.save())) {
    throw new Error("Could not save the workspace settings document.");
  }
}
