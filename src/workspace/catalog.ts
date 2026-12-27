import * as fs from "fs";
import * as vscode from "vscode";
import { messagePatterns, type MessagePattern } from "../analysis/inference";
import { definitions } from "../definitions/DefinitionIndex";
import { parseMessageFile, withoutBom } from "../definitions/parseMessageFile";
import { parseProperties, propertyLineBreak } from "../definitions/properties";
import { propertyKeyIndex } from "../definitions/propertyKeyIndex";
import { isYamlFile, yamlMessages } from "../definitions/yamlMessages";
import { hasInvalidMessageFile, openMessages } from "./loader";
import { propertyKeyRange } from "./ranges";
import { findPropertiesFiles } from "./resolveFiles";

export { addPropertyKey } from "./addPropertyKey";
export { diskRevision } from "./diskRevision";
export {
  hasInvalidMessageFile, isCurrentMessageFile, isMessageFile, loadPropertyDefinitions, messageFileLabel, updateMessageDocument, updatePropertyValue
} from "./loader";
export { messageKeyRanges, type PropertyRanges } from "./ranges";
export { findPropertiesFiles, resolvePropertyFiles } from "./resolveFiles";
export { isExcludedFile } from "./sourceFiles";

/**
 * Records the actual inputs to a source's diagnostics, including missing
 * definitions and unsaved edits that might subsequently be discarded.
 *
 * @param keys All candidate keys in the source.
 */
export function messageSnapshot(keys: ReadonlySet<string>) {
  const values = new Map<string, string | undefined>();
  for (const key of keys) {
    values.set(key, getPropertyValue(key));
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
    const next = getPropertyValue(key);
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
  return definitions.keys();
}

/**
 * Returns whether the cache contains the key, including keys with empty values.
 *
 * @param key Property key to look up.
 */
export function isPropertyDefined(key: string): boolean {
  return definitions.has(key);
}

/**
 * Returns the cached property value or `undefined` if the key is missing.
 *
 * @param key Property key to look up.
 */
export function getPropertyValue(key: string): string | undefined {
  return definitions.value(key);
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
    const winner = definitions.find(key);
    return winner
      ? {
          filePath: winner.filePath,
          range: propertyKeyRange(winner.lines, winner.entry),
        }
      : null;
  }
  const open = openMessages();
  for (const { fsPath } of await findPropertiesFiles()) {
    if (!fs.existsSync(fsPath)) {
      continue;
    }
    const { lines, entries } = parseMessageFile(
      fsPath,
      open.get(fsPath)?.getText() ?? withoutBom(fs.readFileSync(fsPath, "utf-8")),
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
