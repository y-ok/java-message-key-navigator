import * as vscode from "vscode";
import { projectFlow } from "../analysis/ProjectFlow";
import {
  getPropertyFileGlobs,
  registerMessageFiles,
} from "../settings/messageFiles";
import { affectsUnusedKeys } from "../settings/messageKeyUsageSettings";
import { type DefinitionChanges } from "../validation/definitionChanges";
import { type ValidationSession } from "../validation/session";
import { validateWorkspaceFiles } from "../validation/workspaceScan";
import { isExcludedFile } from "../workspace/catalog";
import { JAVA_INCLUDE_PATTERN, KOTLIN_PATTERN } from "../workspace/patterns";
import { isGeneratedSource, sourcePath } from "../workspace/sourceFiles";

/**
 * Tracks workspace file events and replaces message watchers on reconfiguration.
 *
 * @param context Extension lifetime for subscriptions.
 * @param session Workspace validation services.
 * @param changes Batch handler for definition changes.
 * @param initialPropertyFileGlobs Configured patterns at activation.
 */
export function registerWatchers(
  context: vscode.ExtensionContext,
  session: ValidationSession,
  changes: DefinitionChanges,
  initialPropertyFileGlobs: string[],
) {
  const { scheduler, selection, unused, editedSources, source } = session;
  const {
    sources,
    sourceValidationCache,
    clearDiagnosticsForUri,
    validateSourceUri,
    refreshFlows,
  } = source;
  const { revalidateOnPropChange } = changes;
  const updateSetup = registerMessageFiles(
    context,
    initialPropertyFileGlobs.length > 0,
  );
  // Each watcher owns its event listeners. Keep just the current generation
  // on the extension lifetime, even after repeated configuration edits.
  const watchers: vscode.FileSystemWatcher[] = [];
  const releaseWatchers = () => {
    for (const watcher of watchers) {
      watcher.dispose();
    }
    watchers.length = 0;
  };
  context.subscriptions.push({ dispose: releaseWatchers });

  const watchMessages = (pattern: vscode.GlobPattern) => {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    watchers.push(watcher);
    watcher.onDidCreate(() => revalidateOnPropChange());
    watcher.onDidChange(revalidateOnPropChange);
    watcher.onDidDelete(() => revalidateOnPropChange());
  };

  const createPropWatchers = (globs: string[]) => {
    releaseWatchers();
    const folders = vscode.workspace.workspaceFolders;
    for (const glob of new Set(globs)) {
      if (!folders?.length) {
        watchMessages(glob);
        continue;
      }
      // findFiles resolves globs from each root. Plain watcher strings
      // match absolute paths, so use the same base explicitly.
      for (const folder of folders) {
        watchMessages(new vscode.RelativePattern(folder, glob));
      }
    }
  };

  const resetSelection = () => {
    unused.begin();
    selection.reset();
    const globs = getPropertyFileGlobs();
    createPropWatchers(globs);
    updateSetup(globs.length > 0);
    return scheduler.enqueue(async () => {
      await validateWorkspaceFiles(session);
    });
  };

  // VS Code restarts the host when the first folder changes. Other
  // folders may come and go without a configuration change.
  if (vscode.workspace.workspaceFolders?.length) {
    context.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(resetSelection),
    );
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      // VS Code can decode the same bytes differently after a settings change.
      if (
        e.affectsConfiguration("files.encoding") ||
        e.affectsConfiguration("files.autoGuessEncoding") ||
        e.affectsConfiguration("files.associations")
      ) {
        sources.clear();
      }
      const affectsPropertyGlobs = e.affectsConfiguration(
        "java-message-key-navigator.propertyFileGlobs",
      );
      const resume = affectsUnusedKeys(e) && unused.reloadSettings();
      if (!affectsPropertyGlobs) {
        if (resume) {
          void scheduler.enqueue(() => unused.finish());
        }
        return;
      }
      void resetSelection();
    }),
  );

  for (const pattern of [JAVA_INCLUDE_PATTERN, KOTLIN_PATTERN]) {
    const sourceFiles = vscode.workspace.createFileSystemWatcher(pattern);
    const refresh = (uri: vscode.Uri, created: boolean) => {
      sources.delete(uri.fsPath);
      if (pattern === KOTLIN_PATTERN) {
        if (isGeneratedSource(sourcePath(uri.fsPath))) {
          return;
        }
        unused.kotlinFiles.set(uri.fsPath, uri);
      }
      if (isExcludedFile(uri.fsPath)) {
        if (pattern === KOTLIN_PATTERN) {
          void scheduler.enqueue(() => unused.refreshSource(uri));
        }
        return;
      }
      void scheduler.enqueue(async () => {
        await validateSourceUri(uri, created);
        if (created && projectFlow.pending) {
          await refreshFlows();
        }
      });
    };
    context.subscriptions.push(
      sourceFiles,
      sourceFiles.onDidCreate((uri) => refresh(uri, true)),
      sourceFiles.onDidChange((uri) => refresh(uri, false)),
      sourceFiles.onDidDelete((uri) => {
        if (unused.kotlinFiles.delete(uri.fsPath)) {
          unused.updateSource(uri.fsPath);
        }
        const cacheKey = uri.fsPath;
        sources.delete(cacheKey);
        sourceValidationCache.delete(cacheKey);
        editedSources.delete(cacheKey);
        scheduler.cancel(uri);
        clearDiagnosticsForUri(uri);
        projectFlow.update(cacheKey);
        if (projectFlow.pending) {
          void scheduler.enqueue(() => refreshFlows());
        }
      }),
    );
  }

  // Include test sources and nonstandard layouts in usage checks.
  const sourceWatcher = vscode.workspace.createFileSystemWatcher("**/*.java");
  const refreshSource = (uri: vscode.Uri) =>
    scheduler.enqueue(() => unused.refreshSource(uri));
  context.subscriptions.push(
    sourceWatcher,
    sourceWatcher.onDidCreate(refreshSource),
    sourceWatcher.onDidChange(refreshSource),
    sourceWatcher.onDidDelete((uri) =>
      scheduler.enqueue(async () => {
        editedSources.delete(uri.fsPath);
        scheduler.cancel(uri);
        unused.updateSource(uri.fsPath);
      }),
    ),
  );

  createPropWatchers(initialPropertyFileGlobs);
}
