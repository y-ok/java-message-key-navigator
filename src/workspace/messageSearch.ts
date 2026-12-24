import * as vscode from "vscode";
import { relativeSourcePath } from "./sourceFiles";

/**
 * Searches alternatives in one request. An empty prefix groups explicit
 * paths, while a wildcard prefix groups extensions in the same directory.
 *
 * @param prefix Shared part of the inclusion pattern.
 * @param names Literal paths or extensions inside the brace expression.
 */
async function searchAlternatives(prefix: string, names: string[]) {
  const matches = new Map<string, vscode.Uri[]>();
  for (const name of names) {
    matches.set(prefix + name, []);
  }
  const pattern = prefix + "{" + names.join(",") + "}";
  const results = await vscode.workspace.findFiles(pattern);
  for (const uri of results) {
    const key = prefix
      ? prefix + uri.fsPath.slice(uri.fsPath.lastIndexOf(".") + 1)
      : relativeSourcePath(uri);
    const files = matches.get(key);
    if (!files) {
      // Casing or nested workspace roots can make a result ambiguous.
      // Retry the original patterns to preserve their priority.
      return;
    }
    files.push(uri);
  }
  return matches;
}

/**
 * Resolves configured paths and globs in priority order for both message
 * lookups and the key addition picker. VS Code evaluates all glob syntax.
 *
 * @param globs Workspace message paths and patterns in priority order.
 */
export async function searchMessageFiles(globs: readonly string[]) {
  const patterns = new Set(globs);
  const groups = new Map<string, string[]>();
  const matches = new Map<string, vscode.Uri[]>();
  for (const pattern of patterns) {
    matches.set(pattern, []);
    const wildcard = pattern.match(/^(.*\*\.)(properties|yml|yaml)$/);
    // Only batch directory-qualified literal paths without glob or brace
    // syntax, and patterns that differ only by the file extension.
    if (!wildcard && !/^[^\\/:*?{},[\]]+\/[^\\:*?{},[\]]+$/.test(pattern)) {
      continue;
    }
    const prefix = wildcard?.[1] ?? "";
    const names = groups.get(prefix) ?? [];
    names.push(wildcard?.[2] ?? pattern);
    groups.set(prefix, names);
  }
  for (const [prefix, names] of groups) {
    if (names.length < 2) {
      continue;
    }
    const results = await searchAlternatives(prefix, names);
    if (results) {
      for (const [pattern, files] of results) {
        matches.set(pattern, files);
        patterns.delete(pattern);
      }
    }
  }
  for (const pattern of patterns) {
    matches.set(pattern, await vscode.workspace.findFiles(pattern));
  }
  return matches;
}
