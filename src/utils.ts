import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { messagePatterns, type MessagePattern } from "./inference";
import { outputChannel } from "./outputChannel";
import {
  invalidatePropertyKeyIndex,
  propertyKeyIndex,
} from "./propertyKeyIndex";

/**
 * In-memory cache of resolved message keys and property values.
 */
let propertyCache: Record<string, string> = {};
let loadedFiles = new Set<string>();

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
 * Loads each matching file once, replaces the cached values and file paths, and
 * invalidates the shared key index. Later definitions override earlier values
 * for the same key.
 *
 * @param customPropertyGlobs Optional patterns overriding workspace settings.
 */
export async function loadPropertyDefinitions(
  customPropertyGlobs: string[] = [],
): Promise<void> {
  // Publish paths and values together after all globs have resolved.
  const files = new Set<string>();
  const values: Record<string, string> = Object.create(null);

  // Choose the glob list, falling back to workspace settings when needed.
  const config = vscode.workspace.getConfiguration(
    "java-message-key-navigator",
  );
  const globs: string[] =
    customPropertyGlobs.length > 0
      ? customPropertyGlobs
      : config.get<string[]>("propertyFileGlobs", []);

  // Expand each glob and load every matching properties file.
  for (const pattern of globs) {
    outputChannel.appendLine(`🔍 findFiles pattern: ${pattern}`);
    const uris = await vscode.workspace.findFiles(pattern);
    outputChannel.appendLine(
      `  → found: ${uris.map((u) => u.fsPath).join(", ") || "none"}`,
    );
    for (const uri of uris) {
      const fp = uri.fsPath;
      if (files.has(fp) || !fs.existsSync(fp)) {
        continue;
      }
      files.add(fp);
      outputChannel.appendLine(`🔄 Loading properties: ${fp}`);
      const content = fs.readFileSync(fp, "utf-8");
      content
        .split(/\r?\n/)
        .filter((l) => l.trim() && !l.startsWith("#"))
        .forEach((line) => {
          const [key, ...valueParts] = line.split("=");
          values[key.trim()] = valueParts.join("=").trim();
        });
    }
  }
  propertyCache = values;
  invalidatePropertyKeyIndex();
  loadedFiles = files;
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
 * @param documentText Java source text used for message key inference.
 */
export function getCustomPatterns(documentText = ""): MessagePattern[] {
  return messagePatterns(documentText, propertyKeyIndex(getAllPropertyKeys));
}

/**
 * Returns the file path and key range of the first matching definition, or
 * `null` if no configured file defines the key.
 *
 * @param key Property key to locate.
 */
export async function findPropertyLocation(
  key: string,
): Promise<{ filePath: string; range: vscode.Range } | null> {
  const config = vscode.workspace.getConfiguration(
    "java-message-key-navigator",
  );
  const customGlobs = config.get<string[]>("propertyFileGlobs", []);
  for (const pattern of customGlobs) {
    const uris = await vscode.workspace.findFiles(pattern);
    for (const uri of uris) {
      const fp = uri.fsPath;
      if (!fs.existsSync(fp)) {
        continue;
      }
      const lines = fs.readFileSync(fp, "utf-8").split(/\r?\n/);
      const idx = lines.findIndex((l) => l.trim().startsWith(`${key}=`));
      if (idx !== -1) {
        const keyStart = lines[idx].indexOf(key);
        return {
          filePath: fp,
          range: new vscode.Range(
            new vscode.Position(idx, keyStart),
            new vscode.Position(idx, keyStart + key.length),
          ),
        };
      }
    }
  }
  return null;
}

/**
 * Inserts a missing key with an empty value, updates the cache, and moves the
 * caret after the equals sign. Existing keys are left unchanged.
 *
 * @param key Property key to insert.
 * @param fileToUse Glob, relative path, or absolute path to the target file.
 */
export async function addPropertyKey(key: string, fileToUse: string) {
  // Resolve a glob or relative path to a concrete properties file.
  let targetPath = fileToUse;
  if (!path.isAbsolute(fileToUse) || !fs.existsSync(fileToUse)) {
    const uris = await vscode.workspace.findFiles(fileToUse);
    if (uris.length === 0) {
      vscode.window.showErrorMessage(
        `❌ Property file not found: ${fileToUse}`,
      );
      return;
    }
    targetPath = uris[0].fsPath;
  }
  if (!fs.existsSync(targetPath)) {
    vscode.window.showErrorMessage(`❌ Property file not found: ${targetPath}`);
    return;
  }

  // Read the file while preserving its original line ending style.
  const raw = fs.readFileSync(targetPath, "utf-8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const allLines = raw.split(/\r?\n/);
  const label = path.basename(targetPath);

  // Build the list of existing keys, excluding blank lines and comments.
  const keys = allLines
    .map((line) => line.split("=", 1)[0].trim())
    .filter((k) => k && !k.startsWith("#"));

  // Reject duplicate keys.
  if (keys.includes(key)) {
    vscode.window.showWarningMessage(`⚠️ "${key}" already exists in ${label}.`);
    return;
  }

  // Build a key-to-line-number map used to choose the insertion point.
  const keyLineMap = new Map<string, number>();
  allLines.forEach((line, idx) => {
    const rawKey = line.split("=", 1)[0].trim();
    if (rawKey && !rawKey.startsWith("#") && line.includes("=")) {
      keyLineMap.set(rawKey, idx);
    }
  });

  // Combine and sort existing keys with the new key.
  const allKeysSorted = [...keys, key].sort((a, b) => a.localeCompare(b));
  const newIdx = allKeysSorted.indexOf(key);

  let insertIdx: number;
  if (newIdx === allKeysSorted.length - 1) {
    // Insert at the end when the new key sorts last.
    insertIdx = allLines.length;
  } else {
    // Otherwise insert before the next key in sorted order.
    const nextKey = allKeysSorted[newIdx + 1];
    insertIdx = keyLineMap.get(nextKey) ?? allLines.length;
  }

  // Insert the new line and save the file.
  allLines.splice(insertIdx, 0, `${key}=`);
  fs.writeFileSync(targetPath, allLines.join(eol), "utf-8");
  vscode.window.showInformationMessage(
    `✅ Added "${key}" to ${label}! (line ${insertIdx + 1})`,
  );

  // Update only the new key in cache without rebuilding other entries.
  propertyCache[key] = "";
  invalidatePropertyKeyIndex();

  // Open the properties file in the primary editor column.
  const propDoc = await vscode.workspace.openTextDocument(targetPath);
  const propEd = await vscode.window.showTextDocument(propDoc, {
    viewColumn: vscode.ViewColumn.One,
    preserveFocus: false,
    preview: false,
  });

  // Move the caret to the value position on the inserted line.
  const line = propDoc.lineAt(insertIdx);
  const eqIdx = line.text.indexOf("=");
  const pos = new vscode.Position(
    insertIdx,
    eqIdx >= 0 ? eqIdx + 1 : line.text.length,
  );
  propEd.selection = new vscode.Selection(pos, pos);
  propEd.revealRange(new vscode.Range(pos, pos));

  outputChannel.appendLine(
    `📍 Added ${key}= to ${label} at line ${insertIdx + 1}`,
  );
}

/**
 * Returns every `.properties` file matched by the configured globs.
 */
export async function findPropertiesFiles(): Promise<vscode.Uri[]> {
  const globs = vscode.workspace
    .getConfiguration("java-message-key-navigator")
    .get<string[]>("propertyFileGlobs", []);
  const uris: vscode.Uri[] = [];
  for (const glob of globs) {
    const found = await vscode.workspace.findFiles(glob);
    uris.push(...found);
  }
  return uris;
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
  return { lines: doc.getText().split(/\r?\n/) };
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

  for (const uri of await findPropertiesFiles()) {
    const { lines } = await readPropertiesFile(uri);
    for (const line of lines) {
      const m = line.match(/^([^=]+)=(.*)$/);
      if (m && m[1] === key) {
        return m[2].trim();
      }
    }
  }
  return undefined;
}

/**
 * Returns whether the given file path should be excluded from validation.
 *
 * @param filePath Absolute path or workspace-relative path.
 */
export function isExcludedFile(filePath: string): boolean {
  const excludedDirs = [
    "/.git/",
    "/node_modules/",
    "/target/",
    "/build/",
    "/out/",
    "/dist/",
    "/tmp/",
    "/temp/",
    "/src/test/",
    "/src/generated/",
  ];
  // Normalize path separators so the check works on Windows as well.
  const normalized = filePath.replace(/\\/g, "/");
  return excludedDirs.some((dir) => normalized.includes(dir));
}
