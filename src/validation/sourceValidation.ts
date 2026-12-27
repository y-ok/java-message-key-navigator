import * as vscode from "vscode";
import { inferValidationTargets, referencedKeys } from "../analysis/inference";
import { projectFlow } from "../analysis/ProjectFlow";
import { propertyKeyIndex } from "../definitions/propertyKeyIndex";
import type { MessageKeyUsageDiagnostics } from "../keyUsage/MessageKeyUsageDiagnostics";
import {
  getAllPropertyKeys,
  isExcludedFile,
  messageSnapshot,
} from "../workspace/catalog";
import { LibraryIndex, libraryPaths } from "../workspace/javaLibraries";
import { outputChannel } from "../workspace/outputChannel";
import { SourceCache, SourceSnapshot } from "../workspace/SourceCache";
import {
  isSource,
  prepareKotlin,
  type SourceDocument,
} from "../workspace/sourceFiles";
import { validateProperties } from "./keyDiagnostics";
import { validatePlaceholders } from "./placeholderDiagnostics";
import { type Selection } from "./selection";

export type SourceValidation = ReturnType<typeof createSourceValidation>;

/**
 * Shares inference and validation results for all source entry points.
 *
 * @param selection Current ordered set of message files.
 * @param unused Reference tracker for the current workspace.
 * @param validationTimers Paths with deferred editor validation.
 * @param propDiagnostics Missing-key warnings.
 * @param phDiagnostics Placeholder diagnostics.
 */
export function createSourceValidation(
  selection: Selection,
  unused: Pick<MessageKeyUsageDiagnostics, "tracksSource" | "updateSource">,
  validationTimers: ReadonlyMap<string, unknown>,
  propDiagnostics: vscode.DiagnosticCollection,
  phDiagnostics: vscode.DiagnosticCollection,
) {
  const { refreshProperties } = selection;
  const libraries = new LibraryIndex();
  let jars: string[] | undefined;
  const sources = new SourceCache();
  type Validation = {
    text?: string;
    messages: ReturnType<typeof messageSnapshot>;
    warnings: vscode.Diagnostic[];
  };
  const sourceValidationCache = new Map<string, Validation>();
  // Snapshots already have a bounded cache. Remember other contents only
  // while the corresponding editor is alive and its result is still current.
  const validatedEditors = new WeakMap<
    SourceDocument,
    {
      result: Validation;
      text: string;
    }
  >();
  /**
   * Clears key and placeholder diagnostics for a source document.
   *
   * @param uri Document whose diagnostics should be removed.
   */
  const clearDiagnosticsForUri = (uri: vscode.Uri) => {
    propDiagnostics.delete(uri);
    phDiagnostics.delete(uri);
  };
  /**
   * Validates keys and placeholders in an eligible source document and returns
   * whether validation ran.
   *
   * @param document Source document to validate.
   * @param force Whether to revalidate an unchanged document.
   * @param batchGlobs Patterns already loaded for a workspace validation.
   */
  const validateSourceDocument = async (
    document: SourceDocument,
    force = false,
    batchGlobs?: string[],
  ): Promise<boolean> => {
    // Workspace snapshots have already passed both checks during discovery.
    if (
      !(document instanceof SourceSnapshot) &&
      (!isSource(document) || isExcludedFile(document.uri.fsPath))
    ) {
      return false;
    }

    const cacheKey = document.uri.fsPath;
    const text = document.getText();
    if (!force) {
      const previous = sourceValidationCache.get(cacheKey);
      const editor = validatedEditors.get(document);
      if (
        previous &&
        (previous.text === text ||
          (editor?.result === previous && editor.text === text))
      ) {
        return false;
      }
    }

    const propertyFileGlobs = batchGlobs ?? (await refreshProperties());

    if (!propertyFileGlobs.length) {
      return false;
    }
    if (cacheKey.endsWith(".kt")) {
      await prepareKotlin();
    }
    if (document instanceof SourceSnapshot) {
      document.prepareSyntax();
    }
    projectFlow.update(cacheKey, text);
    if (!force && projectFlow.pending) {
      await refreshFlows(cacheKey);
    }
    const references = referencedKeys(text, cacheKey);
    const messages = messageSnapshot(references.keys);
    if (force || unused.tracksSource(document.uri)) {
      unused.updateSource(cacheKey, text, references);
    }
    const inference = inferValidationTargets(
      text,
      propertyKeyIndex(getAllPropertyKeys),
      cacheKey,
    );
    const warnings = await validateProperties(
      document,
      propDiagnostics,
      propertyFileGlobs,
      {
        reloadPropertyDefinitions: false,
        batch: !!batchGlobs,
        inference,
        snapshot: messages,
      },
    );
    await validatePlaceholders(document, phDiagnostics, inference);
    const result: Validation = { messages, warnings };
    if (document instanceof SourceSnapshot || validationTimers.has(cacheKey)) {
      // A message save can validate the pending edit through a second document.
      result.text = text;
    } else {
      validatedEditors.set(document, { result, text });
    }
    sourceValidationCache.set(cacheKey, result);
    return true;
  };

  /**
   * Opens an eligible source file and returns whether validation ran.
   *
   * @param uri Source file to open.
   * @param force Whether to revalidate an unchanged document.
   * @param batchGlobs Patterns shared by the workspace scan and its follow-up checks.
   */
  const validateSourceUri = async (
    uri: vscode.Uri,
    force: boolean,
    batchGlobs?: string[],
  ) => {
    if (!/\.(java|kt)$/.test(uri.fsPath) || isExcludedFile(uri.fsPath)) {
      return false;
    }
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      return await validateSourceDocument(document, force, batchGlobs);
    } catch (err) {
      outputChannel.appendLine(
        `[Error] Failed to validate ${uri.fsPath}: ${err}`,
      );
      return false;
    }
  };

  /**
   * Resolves cross-file inference before choosing the sources to recheck.
   *
   * @param current Path currently being validated, if any.
   */
  const resolveFlows = (current?: string) =>
    projectFlow.resolve(async (types, constructors) => {
      const path = current ?? sourceValidationCache.keys().next().value!;
      jars ??= await libraryPaths(vscode.Uri.file(path));
      return libraries.read(jars, types, constructors);
    });

  /**
   * Updates the shared message targets after a scan or source edit. Recheck
   * only their callers, excluding the document already being validated.
   *
   * @param current Path currently being validated, if any.
   * @param opened Source documents already available during a batch scan.
   * @param batchGlobs Patterns loaded before scanning the workspace.
   */
  const refreshFlows = async (
    current?: string,
    opened?: Map<string, SourceDocument>,
    batchGlobs?: string[],
  ): Promise<void> => {
    // A newly resolved Kotlin signature can change the bindings of a
    // forwarding call. Propagate those changes before publishing diagnostics.
    do {
      const affected = await resolveFlows(current);
      for (const path of affected) {
        if (path !== current) {
          const document = opened?.get(path);
          if (document) {
            await validateSourceDocument(document, true, batchGlobs);
          } else {
            await validateSourceUri(vscode.Uri.file(path), true, batchGlobs);
          }
        }
      }
    } while (projectFlow.pending);
  };

  return {
    sources,
    sourceValidationCache,
    validateSourceDocument,
    validateSourceUri,
    clearDiagnosticsForUri,
    refreshFlows,
    resolveFlows,
    resetScan() {
      propDiagnostics.clear();
      phDiagnostics.clear();
      jars = undefined;
    },
  };
}
