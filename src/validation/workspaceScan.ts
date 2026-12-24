import * as vscode from "vscode";
import { projectFlow } from "../analysis/ProjectFlow";
import { getPropertyFileGlobs } from "../settings/messageFiles";
import { isCurrentMessageFile, isExcludedFile } from "../workspace/catalog";
import { outputChannel } from "../workspace/outputChannel";
import {
  JAVA_EXCLUDE_PATTERN,
  JAVA_INCLUDE_PATTERN,
  KOTLIN_PATTERN,
} from "../workspace/patterns";
import {
  isApplicationJava,
  isGeneratedSource,
  javaScanExcludes,
  relativeSourcePath,
  sourceExcludes,
  type SourceDocument,
} from "../workspace/sourceFiles";
import { type ValidationSession } from "./session";

/**
 * Rebuilds diagnostics for eligible source files and returns the counts of
 * checked, skipped, and discovered files.
 *
 * @param session Services and editor state for this workspace.
 * @param rescan Recover missed message file events during manual validation.
 */
export async function validateWorkspaceFiles(
  session: ValidationSession,
  rescan = false,
) {
  const { scheduler, selection, source, unused, editedMessages } = session;
  const { refreshProperties } = selection;
  const {
    sources,
    sourceValidationCache,
    validateSourceDocument,
    clearDiagnosticsForUri,
    refreshFlows,
  } = source;
  outputChannel.appendLine("🔍 Starting full project validation...");
  // Rebuild diagnostics from scratch during full-workspace validation.
  source.resetScan();
  unused.begin();
  projectFlow.reset();

  // An external edit can precede its watcher event. Refresh only changed
  // definitions and keep unsaved message buffers authoritative.
  const changed = new Set<string>();
  if (!selection.dirty) {
    for (const path of selection.files.keys()) {
      if (!editedMessages.has(path) && !isCurrentMessageFile(path)) {
        changed.add(path);
      }
    }
  }
  const propertyFileGlobs = getPropertyFileGlobs();
  const manual = rescan && !!vscode.workspace.workspaceFolders;
  const wildcard =
    manual && propertyFileGlobs.some((glob) => /[*?{[]/.test(glob));
  const discover =
    wildcard || (manual && selection.files.size < propertyFileGlobs.length);
  await refreshProperties(changed, propertyFileGlobs, discover);

  if (!propertyFileGlobs.length) {
    sources.clear();
    sourceValidationCache.clear();
    return { checked: 0, skipped: 0, total: 0 };
  }
  // The reference search includes tests and nonstandard source directories.
  // Keep the narrower search when no unused-key scan is needed.
  const includeReferences = unused.needsScan;
  // When matching message globs again, combine the two source searches
  // to avoid a third workspace traversal. Kotlin excludes more directories.
  const combined = wildcard && includeReferences;
  const [matches, kotlin] = await Promise.all([
    includeReferences
      ? vscode.workspace.findFiles(
          combined ? "**/*.{java,kt}" : "**/*.java",
          javaScanExcludes,
        )
      : vscode.workspace.findFiles(JAVA_INCLUDE_PATTERN, JAVA_EXCLUDE_PATTERN),
    vscode.workspace.workspaceFolders && !combined
      ? vscode.workspace.findFiles(KOTLIN_PATTERN, sourceExcludes)
      : [],
  ]);
  const files = combined
    ? matches.filter((uri) => uri.fsPath.endsWith(".java"))
    : matches;
  unused.kotlinFiles.clear();
  for (const uri of combined ? matches : (kotlin ?? [])) {
    if (
      uri.fsPath.endsWith(".kt") &&
      (!combined ||
        !isGeneratedSource(uri.fsPath) ||
        !isGeneratedSource(relativeSourcePath(uri)))
    ) {
      unused.kotlinFiles.set(uri.fsPath, uri);
    }
  }

  const found = new Set<string>();
  const opened = new Map<string, SourceDocument>();
  const editors = new Map(
    (vscode.workspace.textDocuments ?? [])
      .filter((doc) => doc.uri.scheme === "file")
      .map((doc) => [doc.uri.fsPath, doc]),
  );
  let checked = 0;
  let skipped = 0;

  for (const file of [...files, ...unused.kotlinFiles.values()]) {
    if (
      includeReferences &&
      file.fsPath.endsWith(".java") &&
      !isApplicationJava(relativeSourcePath(file))
    ) {
      continue;
    }
    if (isExcludedFile(file.fsPath)) {
      continue;
    }
    found.add(file.fsPath);
    try {
      const document = await sources.read(file, editors.get(file.fsPath));
      const updated = await validateSourceDocument(
        document,
        true,
        propertyFileGlobs,
      );
      if (updated) {
        if (
          file.fsPath.endsWith(".kt") ||
          projectFlow.hasReferences(file.fsPath)
        ) {
          opened.set(file.fsPath, document);
        }
        checked++;
      } else {
        skipped++;
      }
    } catch (err) {
      sources.delete(file.fsPath);
      outputChannel.appendLine(
        `[Error] Failed to validate ${file.fsPath}: ${err}`,
      );
    }
  }

  for (const cachedPath of Array.from(sourceValidationCache.keys())) {
    if (found.has(cachedPath)) {
      continue;
    }
    sources.delete(cachedPath);
    sourceValidationCache.delete(cachedPath);
    const staleUri = vscode.Uri.file(cachedPath);
    clearDiagnosticsForUri(staleUri);
    scheduler.cancel(staleUri);
  }

  if (projectFlow.pending) {
    await refreshFlows(undefined, opened, propertyFileGlobs);
  }
  await unused.finish(includeReferences ? files : undefined);
  outputChannel.appendLine(
    `✅ Validation completed: ${checked} updated, ${skipped} unchanged (${found.size} source files).`,
  );
  return { checked, skipped, total: found.size };
}
