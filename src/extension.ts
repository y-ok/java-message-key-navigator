import * as vscode from "vscode";
import { MessageKeyCompletionProvider } from "./CompletionProvider";
import { PropertiesDefinitionProvider } from "./DefinitionProvider";
import { PropertiesHoverProvider } from "./HoverProvider";
import { PropertiesQuickFixProvider } from "./PropertiesQuickFixProvider";
import { validateProperties } from "./PropertyValidator";
import { validatePlaceholders } from "./diagnostic";
import { inferValidationTargets, referencedKeys } from "./inference";
import { LibraryIndex, libraryPaths } from "./javaLibraries";
import {
  addPropertyKeyCommand,
  getPropertyFileGlobs,
  isPropertiesFile,
  registerMessageFiles,
  yamlPattern,
} from "./messageFiles";
import { searchMessageFiles } from "./messageSearch";
import { initializeOutputChannel, outputChannel } from "./outputChannel";
import { messageFormatComparison } from "./placeholders";
import { projectFlow } from "./projectFlow";
import { propertyKeyIndex } from "./propertyKeyIndex";
import {
  isApplicationJava,
  isGeneratedSource,
  isMessagePath,
  isSource,
  javaScanExcludes,
  prepareKotlin,
  relativeSourcePath,
  sourceExcludes,
  sourcePath,
  type SourceDocument,
} from "./source";
import { SourceCache, SourceSnapshot } from "./sourceCache";
import { affectsUnusedKeys, manageIgnoredKeys } from "./unusedKeySettings";
import { UnusedMessageKeys } from "./unusedMessageKeys";
import {
  addPropertyKey,
  getAllPropertyKeys,
  isCurrentMessageFile,
  isExcludedFile,
  isMessageFile,
  loadPropertyDefinitions,
  messageChange,
  messageFileLabel,
  messageSnapshot,
  resolvePropertyFiles,
  updateMessageDocument,
  updatePropertyValue,
} from "./utils";
import { isYamlFile } from "./yamlMessages";

/**
 * Include glob used when validating application sources across the workspace.
 */
const KOTLIN_PATTERN = "**/*.kt";
const JAVA_INCLUDE_PATTERN = "**/src/main/java/**/*.java";

/**
 * Exclude glob used to skip generated, build, and test sources.
 */
const JAVA_EXCLUDE_PATTERN =
  "**/{test,tests,src/test/**,src/generated/**,build/**,out/**,target/**}/**";

/**
 * Filters hover results so excluded files never trigger provider logic.
 */
class FilteredHoverProvider implements vscode.HoverProvider {
  constructor(private base: vscode.HoverProvider) {}

  /**
   * Delegates hover resolution unless the document is excluded.
   *
   * @param document Document where hover was invoked.
   * @param position Hover position inside the document.
   * @param token Cancellation token from VS Code.
   */
  provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ): vscode.ProviderResult<vscode.Hover> {
    if (isExcludedFile(document.uri.fsPath)) {
      return undefined;
    }
    return this.base.provideHover(document, position, token);
  }
}

/**
 * Filters definition lookups so excluded files never trigger provider logic.
 */
class FilteredDefinitionProvider implements vscode.DefinitionProvider {
  constructor(private base: vscode.DefinitionProvider) {}

  /**
   * Delegates definition resolution unless the document is excluded.
   *
   * @param document Document where definition lookup was invoked.
   * @param position Cursor position to resolve.
   * @param token Cancellation token from VS Code.
   */
  provideDefinition(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ): vscode.ProviderResult<vscode.Definition | vscode.LocationLink[]> {
    if (isExcludedFile(document.uri.fsPath)) {
      return undefined;
    }
    return this.base.provideDefinition(document, position, token);
  }
}

/**
 * Filters quick-fix actions so excluded files never trigger provider logic.
 */
class FilteredQuickFixProvider implements vscode.CodeActionProvider {
  constructor(private base: vscode.CodeActionProvider) {}

  /**
   * Delegates code action creation unless the document is excluded.
   *
   * @param document Document where quick fixes were requested.
   * @param range Selected or diagnostic range for the action request.
   * @param context Code-action context including diagnostics.
   * @param token Cancellation token from VS Code.
   */
  provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext,
    token: vscode.CancellationToken,
  ): vscode.ProviderResult<(vscode.CodeAction | vscode.Command)[]> {
    if (isExcludedFile(document.uri.fsPath)) {
      return [];
    }
    return this.base.provideCodeActions(document, range as any, context, token);
  }
}

/**
 * Filters completion requests so excluded files never trigger provider logic.
 */
class FilteredCompletionProvider implements vscode.CompletionItemProvider {
  constructor(private base: vscode.CompletionItemProvider) {}

  /**
   * Delegates completion resolution unless the document is excluded.
   *
   * @param document Document where completion was requested.
   * @param position Caret position for completion lookup.
   * @param token Cancellation token from VS Code.
   * @param context Completion invocation context.
   */
  provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
    context: vscode.CompletionContext,
  ): vscode.ProviderResult<vscode.CompletionItem[] | vscode.CompletionList> {
    if (isExcludedFile(document.uri.fsPath)) {
      return undefined;
    }
    return this.base.provideCompletionItems(document, position, token, context);
  }
}

/**
 * Activates the extension and registers providers, commands, and validators.
 *
 * @param context Extension context used to register subscriptions.
 */
export async function activate(
  context: vscode.ExtensionContext & { secrets?: any },
) {
  initializeOutputChannel();

  /**
   * Builds an order-sensitive signature for the property file patterns.
   *
   * @param globs Property file patterns in configuration order.
   */
  const toGlobSignature = (globs: string[]): string => globs.join("\u0000");

  const initialPropertyFileGlobs = getPropertyFileGlobs();
  const selector: vscode.DocumentSelector = [
    { language: "java", scheme: "file" },
    { pattern: KOTLIN_PATTERN, scheme: "file" },
  ];
  const propertySelector = {
    scheme: "file",
    pattern: "**/*.properties",
  } as const;
  const yamlSelector = { scheme: "file", pattern: yamlPattern };
  const propDiagnostics =
    vscode.languages.createDiagnosticCollection("messages");
  const phDiagnostics =
    vscode.languages.createDiagnosticCollection("placeholders");
  const duplicateDiagnostics = vscode.languages.createDiagnosticCollection(
    "duplicatePropertyKeys",
  );
  context.subscriptions.push(
    propDiagnostics,
    phDiagnostics,
    duplicateDiagnostics,
  );

  const definitions = await loadPropertyDefinitions(
    initialPropertyFileGlobs,
    duplicateDiagnostics,
  );
  // The user may change warning settings while the file search is running.
  const validationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const unused = new UnusedMessageKeys(validationTimers);
  context.subscriptions.push(unused.diagnostics);
  unused.setDefinitions(definitions);
  projectFlow.reset();
  projectFlow.setDefinitions(definitions);
  const libraries = new LibraryIndex();
  let jars: string[] | undefined;
  outputChannel.appendLine("✅ Java Message Key Navigator is now active");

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
  // Editor changes update previews before the corresponding save arrives.
  const editedSources = new Set<string>();
  const editedMessages = new Set<string>();
  const pendingEdits = new Map<string, vscode.TextDocument>();
  let selectedFiles = new Map(
    [...definitions.keys()].map((uri) => [uri.fsPath, uri]),
  );
  let propertyCacheDirty = false;
  let propertyGlobSignature = toGlobSignature(initialPropertyFileGlobs);
  let validationQueue: Promise<void> = Promise.resolve();

  /**
   * Runs a validation task after earlier queued tasks have finished.
   *
   * @param task Validation work to append to the queue.
   */
  const queueValidation = (task: () => Promise<void>) => {
    validationQueue = validationQueue.then(task).catch((err) => {
      outputChannel.appendLine(`[Error] Validation queue failed: ${err}`);
    });
    return validationQueue;
  };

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
   * Cancels pending validation for a source document.
   *
   * @param uri Document whose validation timer should be cleared.
   */
  const clearValidationTimer = (uri: vscode.Uri) => {
    const cacheKey = uri.fsPath;
    const timer = validationTimers.get(cacheKey);
    if (!timer) {
      return;
    }
    clearTimeout(timer);
    pendingEdits.delete(cacheKey);
    validationTimers.delete(cacheKey);
  };

  /**
   * Reloads property definitions when a file or the configured patterns change
   * and returns the current patterns.
   *
   * @param paths Files whose cached content may be stale.
   * @param propertyFileGlobs Workspace patterns, shared during a full scan.
   * @param rescan Check glob membership on an explicit workspace validation.
   */
  const refreshProperties = async (
    paths?: Set<string>,
    propertyFileGlobs = getPropertyFileGlobs(),
    rescan = false,
  ) => {
    const nextSignature = toGlobSignature(propertyFileGlobs);
    const sameSelection = propertyGlobSignature === nextSignature;
    const reload = propertyCacheDirty || !sameSelection;
    let files = selectedFiles;
    if (!reload && rescan) {
      const matches = await resolvePropertyFiles(propertyFileGlobs);
      const pathsInOrder = [...selectedFiles.keys()];
      if (
        matches.length !== pathsInOrder.length ||
        matches.some((uri, i) => uri.fsPath !== pathsInOrder[i])
      ) {
        files = new Map(matches.map((uri) => [uri.fsPath, uri]));
      }
    }
    const changed = paths && (paths.size || files !== selectedFiles);
    if (reload || changed) {
      const refreshed =
        changed && sameSelection
          ? await loadPropertyDefinitions(
              propertyFileGlobs,
              duplicateDiagnostics,
              { files, paths },
            )
          : await loadPropertyDefinitions(
              propertyFileGlobs,
              duplicateDiagnostics,
            );
      selectedFiles = new Map(
        [...refreshed.keys()].map((uri) => [uri.fsPath, uri]),
      );
      unused.setDefinitions(refreshed);
      projectFlow.setDefinitions(refreshed);
      propertyGlobSignature = nextSignature;
      propertyCacheDirty = false;
    }
    return propertyFileGlobs;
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
    const keys = referencedKeys(text, cacheKey);
    const messages = messageSnapshot(keys);
    if (force || unused.tracksSource(document.uri)) {
      unused.updateSource(cacheKey, text, keys);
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
    projectFlow.resolve(async (types) => {
      const path = current ?? sourceValidationCache.keys().next().value!;
      jars ??= await libraryPaths(vscode.Uri.file(path));
      return libraries.read(jars, types);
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

  /**
   * Rebuilds diagnostics for eligible source files and returns the counts of
   * checked, skipped, and discovered files.
   *
   * @param rescan Recover missed message file events during manual validation.
   */
  const validateWorkspaceFiles = async (
    rescan = false,
  ): Promise<{
    checked: number;
    skipped: number;
    total: number;
  }> => {
    outputChannel.appendLine("🔍 Starting full project validation...");
    // Rebuild diagnostics from scratch during full-workspace validation.
    propDiagnostics.clear();
    phDiagnostics.clear();
    unused.begin();
    projectFlow.reset();
    jars = undefined;

    // An external edit can precede its watcher event. Refresh only changed
    // definitions and keep unsaved message buffers authoritative.
    const changed = new Set<string>();
    if (!propertyCacheDirty) {
      for (const path of selectedFiles.keys()) {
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
      wildcard || (manual && selectedFiles.size < propertyFileGlobs.length);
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
        : vscode.workspace.findFiles(
            JAVA_INCLUDE_PATTERN,
            JAVA_EXCLUDE_PATTERN,
          ),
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
      clearValidationTimer(staleUri);
    }

    if (projectFlow.pending) {
      await refreshFlows(undefined, opened, propertyFileGlobs);
    }
    await unused.finish(includeReferences ? files : undefined);
    outputChannel.appendLine(
      `✅ Validation completed: ${checked} updated, ${skipped} unchanged (${found.size} source files).`,
    );
    return { checked, skipped, total: found.size };
  };

  let pendingChanges: { paths: Set<string>; rescan: boolean } | undefined;

  /**
   * Batches save and watcher notifications. Compare effective values with
   * the last validation so a later notification cannot repeat the work.
   * Creation and deletion require rediscovering the ordered selection.
   *
   * @param uri Changed file, omitted when the selection may have changed.
   */
  const revalidateOnPropChange = (uri?: vscode.Uri) => {
    const batch = pendingChanges ?? { paths: new Set<string>(), rescan: false };
    if (uri && selectedFiles.has(uri.fsPath)) {
      batch.paths.add(uri.fsPath);
    } else {
      batch.rescan = true;
    }
    if (pendingChanges) {
      return validationQueue;
    }
    pendingChanges = batch;
    return queueValidation(async () => {
      pendingChanges = undefined;
      // Check after earlier loads complete, including a save that was still
      // being processed when the watcher fired.
      if (!batch.rescan) {
        for (const path of batch.paths) {
          if (isCurrentMessageFile(path)) {
            batch.paths.delete(path);
          }
        }
        if (!batch.paths.size) {
          return;
        }
      }
      const hadFiles = selectedFiles.size > 0;
      propertyCacheDirty = true;
      const globs = await refreshProperties(
        batch.rescan ? undefined : batch.paths,
      );

      const affected = new Set(projectFlow.pending ? await resolveFlows() : []);
      // If neither search resolved the notified file, retain the conservative
      // refresh for workspaces with no known selection.
      const unresolved = !hadFiles && !selectedFiles.size;
      const sameFormat = messageFormatComparison();
      for (const [path, source] of sourceValidationCache) {
        // Pending source edits can invalidate a cached warning's position.
        const pending = validationTimers.has(path);
        const change = unresolved
          ? "revalidate"
          : messageChange(source.messages, sameFormat, pending);
        if (change === "revalidate" || (change === "restore" && pending)) {
          affected.add(path);
        } else if (change && !affected.has(path)) {
          source.messages.invalid = change === "hide";
          if (source.warnings.length) {
            propDiagnostics.set(
              vscode.Uri.file(path),
              source.messages.invalid ? [] : source.warnings,
            );
          }
        }
      }
      for (const fsPath of affected) {
        await validateSourceUri(vscode.Uri.file(fsPath), true, globs);
      }
      if (projectFlow.pending) {
        await refreshFlows(undefined, undefined, globs);
      }
      await unused.finish();
    });
  };

  /**
   * Schedules validation after the document has been idle for 500 milliseconds.
   *
   * @param doc Source document that changed.
   * @param edited Whether an edit may have changed the indexed references.
   */
  const scheduleAll = (doc: vscode.TextDocument, edited = false) => {
    if (
      !isSource(doc) ||
      (isExcludedFile(doc.uri.fsPath) && !unused.tracksSource(doc.uri))
    ) {
      return;
    }
    if ((edited || doc.isDirty) && doc.uri.scheme === "file") {
      editedSources.add(doc.uri.fsPath);
    }
    clearValidationTimer(doc.uri);
    const timer = setTimeout(() => {
      validationTimers.delete(doc.uri.fsPath);
      if (!doc.isDirty) {
        editedSources.delete(doc.uri.fsPath);
      }
      if (isExcludedFile(doc.uri.fsPath)) {
        unused.updateSource(doc.uri.fsPath, doc.getText());
        return;
      }
      outputChannel.appendLine("🔍 Re-validating properties and placeholders…");
      void validateSourceDocument(doc).catch((err) => {
        outputChannel.appendLine(
          `[Error] Failed to validate ${doc.uri.fsPath}: ${err}`,
        );
      });
    }, 500);
    validationTimers.set(doc.uri.fsPath, timer);
  };

  /**
   * Shares freshly parsed key ranges with the unused-key check.
   *
   * @param document Local message file being edited.
   */
  const updateMessage = (document: vscode.TextDocument) => {
    const ranges = updateMessageDocument(document);
    if (ranges) {
      editedMessages.add(document.uri.fsPath);
      unused.updateProperties(document, ranges);
    }
  };

  /**
   * Applies outstanding edits before navigating, even during the typing
   * delay. Wait for a queued workspace refresh only if definitions changed.
   */
  const prepareDefinitionLookup = async () => {
    if (pendingChanges || propertyCacheDirty) {
      await validationQueue;
    }
    for (const document of pendingEdits.values()) {
      clearValidationTimer(document.uri);
      updateMessage(document);
    }
  };

  context.subscriptions.push(
    // Hover provider
    vscode.languages.registerHoverProvider(
      selector,
      new FilteredHoverProvider(new PropertiesHoverProvider(propDiagnostics)),
    ),
    vscode.languages.registerHoverProvider(propertySelector, unused),
    vscode.languages.registerHoverProvider(yamlSelector, unused),
    // Definition provider
    vscode.languages.registerDefinitionProvider(
      selector,
      new FilteredDefinitionProvider(
        new PropertiesDefinitionProvider(prepareDefinitionLookup),
      ),
    ),
    // Code action provider (Quick Fix)
    vscode.languages.registerCodeActionsProvider(
      selector,
      new FilteredQuickFixProvider(new PropertiesQuickFixProvider()),
      {
        providedCodeActionKinds:
          PropertiesQuickFixProvider.providedCodeActionKinds,
      },
    ),
    vscode.languages.registerCodeActionsProvider(propertySelector, unused, {
      providedCodeActionKinds: [vscode.CodeActionKind.QuickFix],
    }),
    vscode.languages.registerCodeActionsProvider(yamlSelector, unused, {
      providedCodeActionKinds: [vscode.CodeActionKind.QuickFix],
    }),
    // Completion item provider
    vscode.languages.registerCompletionItemProvider(
      selector,
      new FilteredCompletionProvider(new MessageKeyCompletionProvider()),
      '"',
    ),
    // Quick Fix command handler
    vscode.commands.registerCommand(
      addPropertyKeyCommand,
      async (key: string) => {
        const globs = getPropertyFileGlobs();
        if (globs.length === 0) {
          vscode.window.showWarningMessage(
            "No propertyFileGlobs defined in settings.",
          );
          return;
        }

        const uris = new Map<string, vscode.Uri>();
        for (const found of (await searchMessageFiles(globs)).values()) {
          for (const uri of found) {
            if (isMessagePath(uri.fsPath)) {
              uris.set(uri.fsPath, uri);
            }
          }
        }
        if (uris.size === 0) {
          vscode.window.showWarningMessage(
            "No properties files found matching propertyFileGlobs.",
          );
          return;
        }

        const picks = Array.from(uris.values(), (uri) => ({
          label: vscode.workspace.asRelativePath(uri),
          uri,
        }));
        const selected = await vscode.window.showQuickPick(picks, {
          placeHolder: `Select ${messageFileLabel} to add the key "${key}"`,
        });
        if (!selected) {
          vscode.window.showInformationMessage("Key addition canceled.");
          return;
        }

        await addPropertyKey(key, selected.uri.fsPath);

        await revalidateOnPropChange(selected.uri);
      },
    ),
  );

  // Wait for queued file changes before acting on a warning link.
  context.subscriptions.push(
    vscode.commands.registerCommand(
      UnusedMessageKeys.deleteCommand,
      (token: unknown) =>
        queueValidation(() => unused.handleHover("delete", token)),
    ),
    vscode.commands.registerCommand(
      UnusedMessageKeys.ignoreCommand,
      async (token: unknown) => {
        // Let file events continue to run while the confirmation is open.
        await validationQueue;
        await unused.handleHover("ignore", token);
      },
    ),
    vscode.commands.registerCommand(
      "java-message-key-navigator.manageIgnoredKeys",
      manageIgnoredKeys,
    ),
  );

  // Validate all source files in the workspace.
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "java-message-key-navigator.validateAll",
      async () => {
        await queueValidation(async () => {
          const { checked } = await validateWorkspaceFiles(true);
          const unit = unused.kotlinFiles.size
            ? checked === 1
              ? "source file"
              : "source files"
            : "Java files";
          vscode.window.showInformationMessage(
            `✅ Validation completed for ${checked} ${unit}`,
          );
        });
      },
    ),
  );

  /**
   * Checks selected message files by path, including editors using another
   * language mode. Wait for any in-progress workspace scan before publishing.
   *
   * @param document Document opened or brought to the foreground.
   */
  const checkDocument = (document: vscode.TextDocument) => {
    if (isPropertiesFile(document.uri)) {
      return queueValidation(async () => {
        if (!document.isClosed && unused.updateProperties(document)) {
          await unused.finish();
        }
      });
    }
    scheduleAll(document);
  };

  // Trigger validation on open, change, save, and active-editor switches.
  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument(checkDocument),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges?.length && e.document.uri.scheme === "file") {
        const { document } = e;
        const { uri } = document;
        if (isPropertiesFile(uri) && isMessageFile(uri)) {
          const yaml = isYamlFile(uri.fsPath);
          const [change] = e.contentChanges;
          if (!yaml && !change.range) {
            // Whole-document replacements have no reliable edit offsets.
            clearValidationTimer(uri);
            updateMessage(document);
            return;
          }
          if (
            !yaml &&
            !pendingEdits.has(uri.fsPath) &&
            e.contentChanges.length === 1 &&
            updatePropertyValue(document, change)
          ) {
            editedMessages.add(uri.fsPath);
            return;
          }
          // Coalesce structural edits until the user pauses typing.
          clearValidationTimer(uri);
          pendingEdits.set(uri.fsPath, document);
          validationTimers.set(
            uri.fsPath,
            setTimeout(
              () => {
                pendingEdits.delete(uri.fsPath);
                validationTimers.delete(uri.fsPath);
                updateMessage(document);
              },
              yaml ? 500 : 150,
            ),
          );
          return;
        }
      }
      scheduleAll(e.document, !!e.contentChanges?.length);
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (isSource(doc)) {
        scheduleAll(doc);
        return;
      }
      if (
        selectedFiles.has(doc.uri.fsPath) ||
        (!selectedFiles.size &&
          !vscode.workspace.workspaceFolders?.length &&
          getPropertyFileGlobs().some((glob) =>
            doc.uri.fsPath.replace(/\\/g, "/").endsWith("/" + glob),
          ))
      ) {
        clearValidationTimer(doc.uri);
        editedMessages.delete(doc.uri.fsPath);
        return revalidateOnPropChange(doc.uri);
      }
    }),
    vscode.window.onDidChangeActiveTextEditor(
      (ed) => ed?.document && checkDocument(ed.document),
    ),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      clearValidationTimer(doc.uri);
      const path = doc.uri.fsPath;
      if (editedSources.delete(path)) {
        // Revert can be followed by close before the typing timer runs.
        // A still-dirty editor must never supply the last saved contents.
        unused.invalidateSource(doc.uri);
        return queueValidation(async () => {
          if (isExcludedFile(path)) {
            await unused.refreshSource(doc.uri);
            return;
          }
          const saved = doc.isDirty ? await sources.read(doc.uri) : doc;
          sourceValidationCache.delete(path);
          await validateSourceDocument(saved);
        });
      }
      if (editedMessages.delete(doc.uri.fsPath) && isMessageFile(doc.uri)) {
        return revalidateOnPropChange(doc.uri);
      }
    }),
  );

  const updateSetup = registerMessageFiles(
    context,
    initialPropertyFileGlobs.length > 0,
  );
  let propWatcherDisposables: vscode.Disposable[] = [];

  /**
   * Replaces the property file watchers when the configured patterns change.
   *
   * @param globs Property file patterns to watch for changes.
   */
  const createPropWatchers = (globs: string[]) => {
    for (const d of propWatcherDisposables) {
      d.dispose();
    }
    propWatcherDisposables = [];
    for (const glob of globs) {
      const w = vscode.workspace.createFileSystemWatcher(glob);
      propWatcherDisposables.push(
        w,
        w.onDidCreate(() => revalidateOnPropChange()),
        w.onDidChange(revalidateOnPropChange),
        w.onDidDelete(() => revalidateOnPropChange()),
      );
    }
    context.subscriptions.push(...propWatcherDisposables);
  };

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
          void queueValidation(() => unused.finish());
        }
        return;
      }
      unused.begin();
      propertyCacheDirty = true;
      propertyGlobSignature = "";
      const globs = getPropertyFileGlobs();
      createPropWatchers(globs);
      updateSetup(globs.length > 0);
      void queueValidation(async () => {
        await validateWorkspaceFiles();
      });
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
          void queueValidation(() => unused.refreshSource(uri));
        }
        return;
      }
      void queueValidation(async () => {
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
        clearValidationTimer(uri);
        clearDiagnosticsForUri(uri);
        projectFlow.update(cacheKey);
        if (projectFlow.pending) {
          void queueValidation(() => refreshFlows());
        }
      }),
    );
  }

  // Include test sources and nonstandard layouts in usage checks.
  const sourceWatcher = vscode.workspace.createFileSystemWatcher("**/*.java");
  const refreshSource = (uri: vscode.Uri) =>
    queueValidation(() => unused.refreshSource(uri));
  context.subscriptions.push(
    sourceWatcher,
    sourceWatcher.onDidCreate(refreshSource),
    sourceWatcher.onDidChange(refreshSource),
    sourceWatcher.onDidDelete((uri) =>
      queueValidation(async () => {
        editedSources.delete(uri.fsPath);
        clearValidationTimer(uri);
        unused.updateSource(uri.fsPath);
      }),
    ),
  );

  createPropWatchers(initialPropertyFileGlobs);

  // Warm the validation cache when a workspace is already open.
  if (vscode.workspace.workspaceFolders?.length) {
    void queueValidation(async () => {
      await validateWorkspaceFiles();
      outputChannel.appendLine("✅ Java validation cache warmed up.");
    });
  }

  // Validate the active editor immediately when one is already open.
  if (vscode.window.activeTextEditor) {
    void checkDocument(vscode.window.activeTextEditor.document);
  }
}
