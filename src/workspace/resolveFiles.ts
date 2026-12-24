import * as vscode from "vscode";
import { searchMessageFiles } from "./messageSearch";
import { outputChannel } from "./outputChannel";
import { isMessagePath } from "./sourceFiles";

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
 * Returns each matching properties file once in lookup order.
 */
export async function findPropertiesFiles(): Promise<vscode.Uri[]> {
  const globs = vscode.workspace
    .getConfiguration("java-message-key-navigator")
    .get<string[]>("propertyFileGlobs", []);
  return resolvePropertyFiles(globs);
}
