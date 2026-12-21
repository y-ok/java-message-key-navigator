import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { messagePatterns, type MessagePattern } from "./inference";
import { searchMessageFiles } from "./messageSearch";
import { outputChannel } from "./outputChannel";
import {
  invalidatePropertyKeyIndex,
  propertyKeyIndex,
} from "./propertyKeyIndex";
import { isGeneratedSource, isMessagePath, sourcePath } from "./source";
import {
  insertYamlMessage,
  isYamlFile,
  pruneYamlCache,
  yamlMessages,
} from "./yamlMessages";

const propertyLineBreak = /\r\n?|\n/;

/**
 * In-memory cache of resolved message keys and property values.
 */
let propertyCache: Record<string, string> = Object.create(null);
type MessageSnapshot = ReturnType<typeof parseMessageFile>;
const cachedRanges = new WeakMap<MessageSnapshot, PropertyRanges>();
type DiskRevision = Pick<
  fs.BigIntStats,
  "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs"
>;
const diskRevisions = new WeakMap<MessageSnapshot, DiskRevision>();
let loadedFiles = new Map<string, MessageSnapshot>();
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
  return loadedFiles.has(uri.fsPath);
}

/**
 * A property value and the source coordinates of its key before decoding.
 * The first definition and the physical end of a continued line are tracked
 * separately from the line where this definition starts.
 */
export type PropertyEntry = {
  key: string;
  value: string;
  line: number;
  lastLine: number;
  start: number;
  keyLength: number;
  firstLine: number;
  hasSeparator: boolean;
  readOnly?: boolean;
  commentStart?: number;
};

/**
 * A repeated key may belong to a YAML group without a message value.
 */
export type DuplicateKey = Pick<
  PropertyEntry,
  "key" | "line" | "lastLine" | "start" | "keyLength" | "firstLine"
>;

/**
 * Decodes one layer of Java properties escapes in a key or value.
 *
 * @param raw Text before escape processing.
 */
function decodeProperty(raw: string): string {
  if (!raw.includes("\\")) {
    return raw;
  }
  const escapes: Record<string, string> = {
    t: "\t",
    n: "\n",
    r: "\r",
    f: "\f",
  };
  return raw.replace(/\\(?:u([\da-fA-F]{4})|(.))/gs, (_, unicode, char) =>
    unicode
      ? String.fromCharCode(parseInt(unicode, 16))
      : (escapes[char] ?? char),
  );
}

// java.util.Properties skips only spaces, tabs and form feeds before keys
// and around separators. Whitespace after the value starts is significant.
const propertyIndent = /^[ \t\f]+/;
const propertySeparator = /^[ \t\f]*(?:[:=][ \t\f]*)?/;

// Only an odd number of trailing backslashes continues a logical line.
const continuation = /(?<!\\)(?:\\\\)*\\$/;

/**
 * Reads one file in source order. The last definition wins, while each
 * duplicate points back to the first definition in this file.
 *
 * @param lines Physical lines of a properties file.
 */
function parseProperties(lines: string[]) {
  const entries = new Map<string, PropertyEntry>();
  const duplicates: PropertyEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = i;
    let text = lines[line].replace(propertyIndent, "");
    if (!text || /^[#!]/.test(text)) {
      continue;
    }
    const start = lines[line].length - text.length;

    while (continuation.test(text)) {
      text = text.slice(0, -1);
      if (i + 1 === lines.length) {
        break;
      }
      text += lines[++i].replace(propertyIndent, "");
    }
    // The first unescaped equals sign, colon or whitespace terminates a key.
    const [rawKey] = /^(?:\\.|[^\\=:\t\f ])*/s.exec(text)!;
    const key = decodeProperty(rawKey);
    const value = text.slice(rawKey.length).replace(propertySeparator, "");
    const firstLine = entries.get(key)?.firstLine ?? line;
    const entry = {
      key,
      value: decodeProperty(value),
      line,
      lastLine: i,
      start,
      firstLine,
      keyLength: rawKey.length,
      hasSeparator: rawKey.length < text.length,
    };
    if (firstLine !== line) {
      duplicates.push(entry);
    }
    entries.set(key, entry);
  }
  return { entries, duplicates };
}

/**
 * Maps the key's source spelling to editor positions across continued lines.
 *
 * @param lines File contents before joining continuations.
 * @param entry Property whose key should be highlighted.
 */
function propertyKeyRange(lines: string[], entry: DuplicateKey): vscode.Range {
  let line = entry.line;
  let end = entry.start + entry.keyLength;
  while (line < entry.lastLine && end >= lines[line].length) {
    end -= lines[line].length - 1;
    line++;
    end += lines[line].length - lines[line].replace(propertyIndent, "").length;
  }
  return new vscode.Range(
    new vscode.Position(entry.line, entry.start),
    new vscode.Position(line, end),
  );
}

/**
 * Key ranges highlight the spelling in the file. The final physical line
 * includes any continuations of the property value.
 */
export type PropertyRanges = Map<
  string,
  {
    range: vscode.Range;
    lastLine: number;
    readOnly?: boolean;
    commentStart?: number;
  }
>;

/**
 * Maps decoded keys to their effective definitions, preserving the source
 * spelling and line continuations when computing the highlighted ranges.
 *
 * @param lines Physical lines of one properties file.
 * @param entries Parsed entries when the file is already being loaded.
 */
export function propertyKeyRanges(
  lines: string[],
  entries = parseProperties(lines).entries,
): PropertyRanges {
  const ranges: PropertyRanges = new Map();
  for (const [key, entry] of entries) {
    if (key) {
      ranges.set(key, {
        range: propertyKeyRange(lines, entry),
        lastLine: entry.lastLine,
        readOnly: entry.readOnly,
        commentStart: entry.commentStart,
      });
    }
  }
  return ranges;
}

/**
 * Selects the parser by file name, keeping editor offsets and disk lookups
 * in the same coordinate system.
 *
 * @param filePath Absolute path of the selected message file.
 * @param text Current file contents.
 */
function parseMessageFile(filePath: string, text: string) {
  if (isYamlFile(filePath)) {
    const { lines, entries, duplicates, problem } = yamlMessages(
      filePath,
      text,
    );
    return { lines, entries, duplicates, problem };
  }
  const lines = text.split(propertyLineBreak);
  return { lines, ...parseProperties(lines), problem: undefined };
}

/**
 * Gives unsaved local edits precedence over the copy on disk. Other schemes
 * can share a path with a file, for example when comparing revisions.
 */
function openMessages() {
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
  const file = loadedFiles.get(document.uri.fsPath)!;
  const entry = next && file.entries.get(next.key);
  if (
    !entry ||
    entry.line !== start.line ||
    entry.lastLine !== start.line ||
    start.character <= entry.start + entry.keyLength
  ) {
    return false;
  }
  diskRevisions.delete(file);
  file.lines[start.line] = line;
  entry.value = next.value;
  // A lower-priority file may define the same key.
  for (const current of loadedFiles.values()) {
    const effective = current.entries.get(entry.key);
    if (effective) {
      propertyCache[entry.key] = effective.value;
      break;
    }
  }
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
  const previous = loadedFiles.get(file);
  if (!previous) {
    return;
  }
  const snapshot = parseMessageFile(file, document.getText());
  loadedFiles.set(file, snapshot);
  const changed = new Set<string>();
  for (const [key, entry] of previous.entries) {
    if (snapshot.entries.get(key)?.value !== entry.value) {
      changed.add(key);
    }
  }
  for (const key of snapshot.entries.keys()) {
    if (!previous.entries.has(key)) {
      changed.add(key);
    }
  }
  for (const key of changed) {
    delete propertyCache[key];
  }
  hasInvalidMessageFile = false;
  for (const current of loadedFiles.values()) {
    hasInvalidMessageFile ||= !!current.problem;
    for (const key of changed) {
      const entry = current.entries.get(key);
      if (entry) {
        propertyCache[key] = entry.value;
        changed.delete(key);
      }
    }
  }
  invalidatePropertyKeyIndex();
  return propertyKeyRanges(snapshot.lines, snapshot.entries);
}

/**
 * Resolves definitions from the open buffer, including pending edits.
 *
 * @param document Selected message file.
 */
export function messageKeyRanges(document: vscode.TextDocument) {
  const text = document.getText();
  const path = document.uri.fsPath;
  return propertyKeyRanges(
    text.split(propertyLineBreak),
    isYamlFile(path) ? yamlMessages(path, text).entries : undefined,
  );
}

/**
 * Expands patterns in configuration order, sorting the matches within each
 * pattern by path. Overlapping patterns retain the first match for each file.
 *
 * @param globs File patterns in order of priority.
 */
export async function resolvePropertyFiles(
  globs: string[],
): Promise<vscode.Uri[]> {
  const files = new Map<string, vscode.Uri>();
  for (const [pattern, uris] of await searchMessageFiles(globs)) {
    outputChannel.appendLine(`🔍 findFiles pattern: ${pattern}`);
    outputChannel.appendLine(
      `  → found: ${uris.map((u) => u.fsPath).join(", ") || "none"}`,
    );
    for (const uri of [...uris].sort((a, b) =>
      a.fsPath.localeCompare(b.fsPath, "en"),
    )) {
      // Keep legacy properties-only selections isolated from other formats.
      if (
        !isMessagePath(uri.fsPath) ||
        (pattern.endsWith(".properties") && !uri.fsPath.endsWith(".properties"))
      ) {
        continue;
      }
      files.set(uri.fsPath, uri);
    }
  }
  return [...files.values()];
}

/**
 * Identifies a local revision across in-place writes and atomic replacement.
 *
 * Reuses the previous identity on a match without formatting big integers
 * or retaining the full Stats object for each source file.
 *
 * @param file Absolute path of a local file.
 * @param previous Last revision read from this path, if available.
 */
export function diskRevision(file: string, previous?: DiskRevision) {
  const info = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info) {
    return;
  }
  const { dev, ino, size, mtimeNs, ctimeNs } = info;
  if (
    previous &&
    previous.mtimeNs === mtimeNs &&
    previous.ctimeNs === ctimeNs &&
    previous.size === size &&
    previous.ino === ino &&
    previous.dev === dev
  ) {
    return previous;
  }
  return { dev, ino, size, mtimeNs, ctimeNs };
}

/**
 * Recognizes a delayed notification for a revision already read from disk.
 * Editor snapshots never carry a disk revision.
 *
 * @param file Absolute path reported by a save or a file watcher.
 */
export function isCurrentMessageFile(file: string) {
  const snapshot = loadedFiles.get(file);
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
  const definitions = new Map<vscode.Uri, PropertyRanges>();
  const files = new Map<string, MessageSnapshot>();
  const values: Record<string, string> = Object.create(null);
  const warnings = new Map<vscode.Uri, vscode.Diagnostic[]>();
  let invalid = false;
  let includesYaml = false;
  const open = openMessages();
  for (const uri of matches) {
    const { fsPath } = uri;
    let snapshot = loadedFiles.get(fsPath);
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
          editor?.getText() ?? fs.readFileSync(fsPath, "utf-8"),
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
      invalid = true;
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
    for (const [key, entry] of entries) {
      values[key] ??= entry.value;
    }
    if (duplicateDiagnostics) {
      const ranges =
        cachedRanges.get(snapshot) ?? propertyKeyRanges(lines, entries);
      cachedRanges.set(snapshot, ranges);
      definitions.set(uri, ranges);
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
  hasInvalidMessageFile = invalid;
  messageFileLabel = includesYaml ? "message file" : "properties file";
  propertyCache = values;
  invalidatePropertyKeyIndex();
  loadedFiles = files;
  if (duplicateDiagnostics) {
    duplicateDiagnostics.clear();
    for (const [uri, diagnostics] of warnings) {
      duplicateDiagnostics.set(uri, diagnostics);
    }
  }
  return definitions;
}

/**
 * Records the actual inputs to a source's diagnostics, including missing
 * definitions and unsaved edits that might subsequently be discarded.
 *
 * @param keys All candidate keys in the source.
 */
export function messageSnapshot(keys: ReadonlySet<string>) {
  const values = new Map<string, string | undefined>();
  for (const key of keys) {
    values.set(key, propertyCache[key]);
  }
  return { values, invalid: hasInvalidMessageFile };
}

/**
 * Reuses diagnostics for wording edits only if their inputs and the
 * referencing source still match. Invalid YAML affects visibility separately.
 *
 * @param snapshot Inputs used during the last successful validation.
 * @param sameFormat Compares the effective placeholder indices.
 * @param pending Whether the referencing source has an edit awaiting validation.
 */
export function messageChange(
  snapshot: ReturnType<typeof messageSnapshot>,
  sameFormat: (
    before: string | undefined,
    after: string | undefined,
  ) => boolean,
  pending: boolean,
) {
  for (const [key, value] of snapshot.values) {
    const next = propertyCache[key];
    if (value === next) {
      continue;
    }
    if (pending || !sameFormat(value, next)) {
      return "revalidate";
    }
    snapshot.values.set(key, next);
  }
  if (snapshot.invalid !== hasInvalidMessageFile) {
    return hasInvalidMessageFile ? "hide" : "restore";
  }
}

/**
 * Returns a new array containing all cached property keys.
 */
export function getAllPropertyKeys(): string[] {
  return Object.keys(propertyCache);
}

/**
 * Returns whether the cache contains the key, including keys with empty values.
 *
 * @param key Property key to look up.
 */
export function isPropertyDefined(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(propertyCache, key);
}

/**
 * Returns the cached property value or `undefined` if the key is missing.
 *
 * @param key Property key to look up.
 */
export function getPropertyValue(key: string): string | undefined {
  return propertyCache[key];
}

/**
 * Builds message key patterns from Java source and the shared property key
 * index. An empty document yields the default Spring pattern.
 *
 * @param documentText Source text used for message key inference.
 * @param path Source file path.
 */
export function getCustomPatterns(
  documentText = "",
  path?: string,
): MessagePattern[] {
  return messagePatterns(
    documentText,
    propertyKeyIndex(getAllPropertyKeys),
    path,
  );
}

/**
 * Returns the file path and key range of the effective definition, or
 * `null` if no configured file defines the key.
 *
 * @param key Property key to locate.
 * @param loaded Use the snapshot just refreshed for a definition request.
 */
export async function findPropertyLocation(
  key: string,
  loaded = false,
): Promise<{ filePath: string; range: vscode.Range } | null> {
  if (loaded) {
    for (const [filePath, { lines, entries }] of loadedFiles) {
      const entry = entries.get(key);
      if (entry) {
        return { filePath, range: propertyKeyRange(lines, entry) };
      }
    }
    return null;
  }
  const open = openMessages();
  for (const { fsPath } of await findPropertiesFiles()) {
    if (!fs.existsSync(fsPath)) {
      continue;
    }
    const { lines, entries } = parseMessageFile(
      fsPath,
      open.get(fsPath)?.getText() ?? fs.readFileSync(fsPath, "utf-8"),
    );
    const entry = entries.get(key);
    if (!entry) {
      continue;
    }
    return { filePath: fsPath, range: propertyKeyRange(lines, entry) };
  }
  return null;
}

/**
 * Keeps the properties file's existing separators, comments and line endings.
 *
 * @param raw File text before insertion.
 * @param allLines Physical lines to edit.
 * @param entries Effective property definitions.
 * @param key Decoded message key to insert.
 */
function insertPropertyMessage(
  raw: string,
  allLines: string[],
  entries: Map<string, PropertyEntry>,
  key: string,
) {
  const eol = propertyLineBreak.exec(raw)?.[0] ?? "\n";
  // Preserve standalone lines without a separator when choosing where to insert.
  const sorted = [...entries.keys(), key].sort((a, b) => a.localeCompare(b));
  const next = entries.get(sorted[sorted.indexOf(key) + 1]);
  const line = next?.hasSeparator ? next.line : allLines.length;

  // Escape separators before inserting the key.
  const escapedKey = key
    .replace(/[\\:= \t\f]|^[#!]/g, "\\$&")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
  const entry = escapedKey + "=";
  const append = line === allLines.length;
  let offset = raw.length;
  if (!append) {
    offset = 0;
    for (let i = 0; i < line; i++) {
      offset += allLines[i].length;
      offset += raw.startsWith("\r\n", offset) ? 2 : 1;
    }
  }
  const addition = append ? eol + entry : entry + eol;
  const text = raw.slice(0, offset) + addition + raw.slice(offset);
  // A final continuation can swallow the new line even though the write succeeds.
  const updated = parseProperties(text.split(propertyLineBreak)).entries;
  if (
    updated.get(key)?.value !== "" ||
    !Array.from(entries).every(
      ([name, old]) => updated.get(name)?.value === old.value,
    )
  ) {
    return;
  }
  return { text, offset, addition, line, escapedKey };
}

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
  const raw = fs.readFileSync(targetPath, "utf-8");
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
    fs.writeFileSync(targetPath, insertion.text, "utf-8");
  }
  vscode.window.showInformationMessage(
    `✅ Added "${key}" to ${label}! (line ${insertIdx + 1})`,
  );

  // Update only the new key in cache without rebuilding other entries.
  propertyCache[key] = "";
  invalidatePropertyKeyIndex();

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

/**
 * Returns each matching properties file once in lookup order.
 */
export async function findPropertiesFiles(): Promise<vscode.Uri[]> {
  const globs = vscode.workspace
    .getConfiguration("java-message-key-navigator")
    .get<string[]>("propertyFileGlobs", []);
  return resolvePropertyFiles(globs);
}

/**
 * Opens a properties file and returns its contents split into lines.
 *
 * @param uri URI of the properties file to read.
 */
export async function readPropertiesFile(
  uri: vscode.Uri,
): Promise<{ lines: string[] }> {
  const doc = await vscode.workspace.openTextDocument(uri);
  return { lines: doc.getText().split(propertyLineBreak) };
}

/**
 * Returns the cached value when available. On a cache miss, searches the
 * configured files in order and returns the first match or `undefined`.
 *
 * @param key Message key to look up.
 */
export async function getMessageValueForKey(
  key: string,
): Promise<string | undefined> {
  const cached = getPropertyValue(key);
  if (cached !== undefined) {
    return cached;
  }

  if (hasInvalidMessageFile) {
    return undefined;
  }
  for (const uri of await findPropertiesFiles()) {
    const { lines } = await readPropertiesFile(uri);
    const entry = isYamlFile(uri.fsPath)
      ? yamlMessages(uri.fsPath, lines.join("\n")).entries.get(key)
      : parseProperties(lines).entries.get(key);
    if (entry) {
      return entry.value;
    }
  }
  return undefined;
}

const excludedPath =
  /(?:^|[\\/])(?:\.git|node_modules|target|build|out|dist|tmp|temp|src[\\/](?:test|generated))[\\/]/;

/**
 * Checks workspace-relative paths so that parent folders cannot hide a
 * project. Ordinary source paths need no workspace lookup.
 *
 * @param filePath Absolute path or workspace-relative path.
 */
export function isExcludedFile(filePath: string): boolean {
  const kotlin = filePath.endsWith(".kt");
  if (
    !excludedPath.test(filePath) &&
    (!kotlin || !isGeneratedSource(filePath))
  ) {
    return false;
  }
  const relative = sourcePath(filePath);
  return excludedPath.test(relative) || (kotlin && isGeneratedSource(relative));
}
