import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { definitions } from "../definitions/DefinitionIndex";
import { withoutBom } from "../definitions/parseMessageFile";
import {
  insertPropertyMessage,
  parseProperties,
  propertyLineBreak,
} from "../definitions/properties";
import {
  insertYamlMessage,
  isYamlFile,
  yamlMessages,
} from "../definitions/yamlMessages";
import { outputChannel } from "./outputChannel";
import { resolvePropertyFiles } from "./resolveFiles";
import { isMessagePath } from "./sourceFiles";
/**
 * Inserts a missing key with an empty value, updates the cache, and moves the
 * caret to the value. Existing keys are left unchanged.
 *
 * @param key Property key to insert.
 * @param fileToUse Glob, relative path, or absolute path to the target file.
 */
export async function addPropertyKey(key: string, fileToUse: string) {
  // Resolve a glob or relative path to a concrete properties file.
  let targetPath = fileToUse;
  if (!path.isAbsolute(fileToUse)) {
    const uris = await resolvePropertyFiles([fileToUse]);
    if (uris.length === 0) {
      vscode.window.showErrorMessage(
        `❌ Property file not found: ${fileToUse}`,
      );
      return;
    }
    targetPath = uris[0].fsPath;
  }
  if (!isMessagePath(targetPath)) {
    vscode.window.showErrorMessage(
      "Select a .properties, .yml or .yaml message file.",
    );
    return;
  }
  if (!fs.existsSync(targetPath)) {
    vscode.window.showErrorMessage(`❌ Property file not found: ${targetPath}`);
    return;
  }

  // Read the file while preserving its original line ending style.
  const contents = fs.readFileSync(targetPath, "utf-8");
  const raw = withoutBom(contents);
  const label = path.basename(targetPath);
  const yaml = isYamlFile(targetPath)
    ? yamlMessages(targetPath, raw)
    : undefined;
  const allLines = raw.split(propertyLineBreak);
  const { entries } = yaml ?? parseProperties(allLines);
  if (entries.has(key)) {
    vscode.window.showWarningMessage(`⚠️ "${key}" already exists in ${label}.`);
    return;
  }

  const openDocument = vscode.workspace.textDocuments?.find(
    (doc) => doc.uri.scheme === "file" && doc.uri.fsPath === targetPath,
  );
  if (
    openDocument &&
    (openDocument.isDirty || openDocument.getText() !== raw)
  ) {
    vscode.window.showWarningMessage(
      `Cannot safely add "${key}" to ${label}. Save or reload the file first.`,
    );
    return;
  }
  const insertion = yaml
    ? insertYamlMessage(raw, yaml, key)
    : insertPropertyMessage(raw, allLines, entries, key);
  if (!insertion) {
    vscode.window.showWarningMessage(
      `Cannot safely add "${key}" to ${label}. Check the file structure and save any pending edits.`,
    );
    return;
  }
  const { line: insertIdx } = insertion;
  if (openDocument) {
    const edit = new vscode.WorkspaceEdit();
    edit.insert(
      openDocument.uri,
      openDocument.positionAt(insertion.offset),
      insertion.addition,
    );
    if (
      !(await vscode.workspace.applyEdit(edit)) ||
      !(await openDocument.save())
    ) {
      vscode.window.showWarningMessage(`Could not save "${key}" in ${label}.`);
      return;
    }
  } else {
    const bom = contents.slice(0, contents.length - raw.length);
    fs.writeFileSync(targetPath, bom + insertion.text, "utf-8");
  }
  vscode.window.showInformationMessage(
    `✅ Added "${key}" to ${label}! (line ${insertIdx + 1})`,
  );

  definitions.added(targetPath, insertion.snapshot, key);

  // Open the message file in the primary editor column.
  const propDoc = await vscode.workspace.openTextDocument(targetPath);
  const propEd = await vscode.window.showTextDocument(propDoc, {
    viewColumn: vscode.ViewColumn.One,
    preserveFocus: false,
    preview: false,
  });

  // Move the caret to the value position on the inserted line.
  let character: number;
  if ("character" in insertion) {
    character = insertion.character;
  } else {
    const line = propDoc.lineAt(insertIdx);
    const eqIdx = line.text.indexOf("=", insertion.escapedKey.length);
    character = eqIdx >= 0 ? eqIdx + 1 : line.text.length;
  }
  const pos = new vscode.Position(insertIdx, character);
  propEd.selection = new vscode.Selection(pos, pos);
  propEd.revealRange(new vscode.Range(pos, pos));

  outputChannel.appendLine(
    `📍 Added ${key} to ${label} at line ${insertIdx + 1}`,
  );
}
