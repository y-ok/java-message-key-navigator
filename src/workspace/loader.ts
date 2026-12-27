import * as fs from "fs";
import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import { interpolationKeys } from "../analysis/validationMessages";
import { definitions } from "../definitions/DefinitionIndex";
import type { MessageSnapshot } from "../definitions/entry";
import { parseMessageFile, withoutBom } from "../definitions/parseMessageFile";
import { continuation, parseProperties } from "../definitions/properties";
import { isYamlFile, pruneYamlCache } from "../definitions/yamlMessages";
import { diskRevision, type DiskRevision } from "./diskRevision";
import { outputChannel } from "./outputChannel";
import {
  propertyKeyRange,
  propertyKeyRanges,
  type PropertyRanges,
} from "./ranges";
import { resolvePropertyFiles } from "./resolveFiles";

const cachedRanges = new WeakMap<MessageSnapshot, PropertyRanges>();
const diskRevisions = new WeakMap<MessageSnapshot, DiskRevision>();
let latestLoad: Promise<Map<vscode.Uri, PropertyRanges>>;
let pendingPatterns: string | undefined;
export let hasInvalidMessageFile = false;
export let messageFileLabel = "properties file";

/**
 * Returns whether the last property load included the file, including files
 * matched by a glob.
 *
 * @param uri File selected in the workspace or Explorer.
 */
export function isMessageFile(uri: vscode.Uri): boolean {
  return !!definitions.file(uri.fsPath);
}

/**
 * Gives unsaved local edits precedence over the copy on disk. Other schemes
 * can share a path with a file, for example when comparing revisions.
 */
export function openMessages() {
  const open = new Map<string, vscode.TextDocument>();
  for (const document of vscode.workspace.textDocuments ?? []) {
    if (document.isDirty && document.uri.scheme === "file") {
      open.set(document.uri.fsPath, document);
    }
  }
  return open;
}

/**
 * Applies a value edit without rebuilding key ranges or unused diagnostics.
 * Key edits, continuations and changes spanning lines need a full parse.
 *
 * @param document Selected properties document after the edit.
 * @param change Single change with positions in the previous version.
 */
export function updatePropertyValue(
  document: vscode.TextDocument,
  change: vscode.TextDocumentContentChangeEvent,
) {
  const { start, end } = change.range;
  if (start.line !== end.line || /[\r\n]/.test(change.text)) {
    return false;
  }
  const line = document.lineAt(start.line).text;
  if (continuation.test(line)) {
    return false;
  }
  const [next] = parseProperties([line]).entries.values();
  const file = definitions.file(document.uri.fsPath)!;
  const entry = next && file.entries.get(next.key);
  if (
    !entry ||
    entry.line !== start.line ||
    entry.lastLine !== start.line ||
    start.character <= entry.start + entry.keyLength ||
    ((entry.value.includes("{") || next.value.includes("{")) &&
      !isDeepStrictEqual(
        interpolationKeys(entry.value),
        interpolationKeys(next.value),
      ))
  ) {
    return false;
  }
  diskRevisions.delete(file);
  file.lines[start.line] = line;
  entry.value = next.value;
  return true;
}

/**
 * Updates one selected file in memory, keeping the first file's precedence.
 * No glob search or disk read is needed while typing.
 *
 * @param document Edited local message document.
 */
export function updateMessageDocument(document: vscode.TextDocument) {
  const file = document.uri.fsPath;
  const previous = definitions.file(file);
  if (!previous) {
    return;
  }
  const snapshot = parseMessageFile(file, document.getText());
  definitions.update(file, snapshot);
  hasInvalidMessageFile = definitions.invalid;
  return propertyKeyRanges(snapshot.lines, snapshot.entries);
}

/**
 * Recognizes a delayed notification for a revision already read from disk.
 * Editor snapshots never carry a disk revision.
 *
 * @param file Absolute path reported by a save or a file watcher.
 */
export function isCurrentMessageFile(file: string) {
  const snapshot = definitions.file(file);
  const revision = snapshot && diskRevisions.get(snapshot);
  return revision !== undefined && revision === diskRevision(file, revision);
}

/**
 * Loads each file once and publishes the values and paths together. For each
 * key the first file defining it takes priority. Returns the definition
 * ranges for workspace diagnostics alongside the duplicate check.
 *
 * @param customPropertyGlobs Optional patterns overriding workspace settings.
 * @param duplicateDiagnostics Collection to refresh when loading the workspace's message files.
 * @param changes Known selection and paths to reread for content-only changes.
 */
export async function loadPropertyDefinitions(
  customPropertyGlobs: string[] = [],
  duplicateDiagnostics?: vscode.DiagnosticCollection,
  changes?: {
    files: ReadonlyMap<string, vscode.Uri>;
    paths: ReadonlySet<string>;
  },
): Promise<Map<vscode.Uri, PropertyRanges>> {
  // Choose the glob list, falling back to workspace settings when needed.
  const config = vscode.workspace.getConfiguration(
    "java-message-key-navigator",
  );
  const globs: string[] =
    customPropertyGlobs.length > 0
      ? customPropertyGlobs
      : config.get<string[]>("propertyFileGlobs", []);

  const signature = JSON.stringify(globs);
  // Navigation can join an ongoing scan. A workspace refresh must still
  // rebuild diagnostics, even when the previous request used the same globs.
  if (!duplicateDiagnostics && signature === pendingPatterns) {
    return latestLoad;
  }
  pendingPatterns = signature;
  const selection = changes
    ? Promise.resolve([...changes.files.values()])
    : resolvePropertyFiles(globs);
  const request: Promise<Map<vscode.Uri, PropertyRanges>> = selection.then(
    (matches) => {
      // Old callers follow the current request, including while it is pending.
      if (request !== latestLoad) {
        return latestLoad;
      }
      return publishDefinitions(matches, duplicateDiagnostics, changes?.paths);
    },
  );
  latestLoad = request;
  try {
    return await request;
  } finally {
    if (request === latestLoad) {
      pendingPatterns = undefined;
    }
  }
}

/**
 * Publishes values, ranges and diagnostics from one completed file search.
 *
 * @param matches Files in lookup order.
 * @param duplicateDiagnostics Collection refreshed by workspace scans.
 * @param changed Paths invalidated by a save or file watcher, omitted on full reloads.
 */
function publishDefinitions(
  matches: vscode.Uri[],
  duplicateDiagnostics?: vscode.DiagnosticCollection,
  changed?: ReadonlySet<string>,
) {
  const locations = new Map<vscode.Uri, PropertyRanges>();
  const files = new Map<string, MessageSnapshot>();
  const warnings = new Map<vscode.Uri, vscode.Diagnostic[]>();
  let includesYaml = false;
  const open = openMessages();
  for (const uri of matches) {
    const { fsPath } = uri;
    let snapshot = definitions.file(fsPath);
    if (!snapshot || !changed || changed.has(fsPath)) {
      const previous = snapshot && diskRevisions.get(snapshot);
      const revision = diskRevision(fsPath, previous);
      if (!revision) {
        continue;
      }
      // A new selection changes priority, but unaffected files retain their
      // parsed entries and ranges. Unsaved buffers take precedence over disk.
      const editor = open.get(fsPath);
      if (!snapshot || editor || previous !== revision) {
        outputChannel.appendLine(`🔄 Loading properties: ${fsPath}`);
        snapshot = parseMessageFile(
          fsPath,
          editor?.getText() ?? withoutBom(fs.readFileSync(fsPath, "utf-8")),
        );
        if (!editor) {
          diskRevisions.set(snapshot, revision);
        }
      }
    }
    files.set(fsPath, snapshot);
    const { lines, entries, duplicates, problem } = snapshot;
    const yaml = isYamlFile(fsPath);
    includesYaml ||= yaml;
    if (problem) {
      if (duplicateDiagnostics) {
        const { line, start, message } = problem;
        const warning = new vscode.Diagnostic(
          new vscode.Range(
            new vscode.Position(line, start),
            new vscode.Position(line, start + 1),
          ),
          "Invalid message YAML: " + message,
          vscode.DiagnosticSeverity.Warning,
        );
        warning.code = "invalidMessageYaml";
        warning.source = "Java Message Key Navigator";
        warnings.set(uri, [warning]);
      }
    }
    if (duplicateDiagnostics) {
      const ranges =
        cachedRanges.get(snapshot) ?? propertyKeyRanges(lines, entries);
      cachedRanges.set(snapshot, ranges);
      locations.set(uri, ranges);
    }
    if (duplicateDiagnostics && duplicates.length) {
      warnings.set(
        uri,
        duplicates.map((entry) => {
          const warning = new vscode.Diagnostic(
            propertyKeyRange(lines, entry),
            `Duplicate property key '${entry.key}'. First defined on line ${entry.firstLine + 1}.`,
            vscode.DiagnosticSeverity.Warning,
          );
          warning.code = "duplicatePropertyKey";
          warning.source = "Java Message Key Navigator";
          return warning;
        }),
      );
    }
  }
  pruneYamlCache(new Set(files.keys()));
  definitions.replace(files);
  hasInvalidMessageFile = definitions.invalid;
  messageFileLabel = includesYaml ? "message file" : "properties file";
  if (duplicateDiagnostics) {
    duplicateDiagnostics.clear();
    for (const [uri, diagnostics] of warnings) {
      duplicateDiagnostics.set(uri, diagnostics);
    }
  }
  return locations;
}
