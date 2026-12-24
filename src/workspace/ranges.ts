import * as vscode from "vscode";
import { interpolationKeys } from "../analysis/validationMessages";
import type { DuplicateKey } from "../definitions/entry";
import {
  parseProperties,
  propertyIndent,
  propertyLineBreak,
} from "../definitions/properties";
import { isYamlFile, yamlMessages } from "../definitions/yamlMessages";

/**
 * Maps the key's source spelling to editor positions across continued lines.
 *
 * @param lines File contents before joining continuations.
 * @param entry Property whose key should be highlighted.
 */
export function propertyKeyRange(
  lines: string[],
  entry: DuplicateKey,
): vscode.Range {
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
 * Records links only for snapshots containing interpolated values.
 * Replacing or discarding an editor snapshot also discards its links.
 */
export const messageLinks = new WeakMap<
  PropertyRanges,
  Map<string, string[]>
>();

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
      if (entry.value.includes("{")) {
        const links = interpolationKeys(entry.value);
        if (links.length) {
          const edges = messageLinks.get(ranges) ?? new Map<string, string[]>();
          edges.set(key, links);
          messageLinks.set(ranges, edges);
        }
      }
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
