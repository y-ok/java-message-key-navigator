import * as vscode from "vscode";
import { MessageKeyCompletionProvider } from "./CompletionProvider";
import { PropertiesDefinitionProvider } from "./DefinitionProvider";
import { PropertiesHoverProvider } from "./HoverProvider";
import { PropertiesQuickFixProvider } from "./PropertiesQuickFixProvider";
import { validateProperties } from "./PropertyValidator";
import { validatePlaceholders } from "./diagnostic";
import { inferValidationTargets } from "./inference";
import { LibraryIndex, libraryPaths } from "./javaLibraries";
import {
  addPropertyKeyCommand,
  getPropertyFileGlobs,
  isPropertiesFile,
  registerMessageFiles,
  yamlPattern,
} from "./messageFiles";
import { initializeOutputChannel, outputChannel } from "./outputChannel";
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
} from "./source";
import { affectsUnusedKeys, manageIgnoredKeys } from "./unusedKeySettings";
import { UnusedMessageKeys } from "./unusedMessageKeys";
import {
  addPropertyKey,
  getAllPropertyKeys,
  isExcludedFile,
  isMessageFile,
  loadPropertyDefinitions,
  messageFileLabel,
  updateMessageDocument,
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

  /**
   * Computes a fingerprint used to skip validation of unchanged source documents.
   *
   * @param text Current source text.
   */
  const computeTextFingerprint = (text: string): string => {
    let hash = 0;
    for (let i = 0; i < text.length; i++) {
      hash = (hash * 31 + text.charCodeAt(i)) | 0;
    }
    return `${text.length}:${hash}`;
  };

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

  const sourceValidationCache = new Map<string, string>();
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
    validationTimers.delete(cacheKey);
  };

  /**
   * Reloads property definitions when a file or the configured patterns change
   * and returns the current patterns.
   */
  const refreshProperties = async () => {
    const propertyFileGlobs = getPropertyFileGlobs();
    const nextSignature = toGlobSignature(propertyFileGlobs);
    if (propertyCacheDirty || propertyGlobSignature !== nextSignature) {
      const refreshed = await loadPropertyDefinitions(
        propertyFileGlobs,
        duplicateDiagnostics,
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
   */
  const validateSourceDocument = async (
    document: vscode.TextDocument,
    force = false,
  ): Promise<boolean> => {
    if (!isSource(document) || isExcludedFile(document.uri.fsPath)) {
      return false;
    }

    const cacheKey = document.uri.fsPath;
    const text = document.getText();
    const fingerprint = computeTextFingerprint(text);
    if (!force && sourceValidationCache.get(cacheKey) === fingerprint) {
      return false;
    }

    const propertyFileGlobs = await refreshProperties();

    if (!propertyFileGlobs.length) {
      return false;
    }
    if (cacheKey.endsWith(".kt")) {
      await prepareKotlin();
    }
    projectFlow.update(cacheKey, text);
    if (!force && projectFlow.pending) {
      await refreshFlows(cacheKey);
    }
    if (force || unused.tracksSource(document.uri)) {
      unused.updateSource(cacheKey, text);
    }
    const inference = inferValidationTargets(
      text,
      propertyKeyIndex(getAllPropertyKeys),
      cacheKey,
    );
    await validateProperties(document, propDiagnostics, propertyFileGlobs, {
      reloadPropertyDefinitions: false,
      inference,
    });
    await validatePlaceholders(document, phDiagnostics, inference);
    sourceValidationCache.set(cacheKey, fingerprint);
    return true;
  };

  /**
   * Opens an eligible source file and returns whether validation ran.
   *
   * @param uri Source file to open.
   * @param force Whether to revalidate an unchanged document.
   */
  const validateSourceUri = async (uri: vscode.Uri, force: boolean) => {
    if (!/\.(java|kt)$/.test(uri.fsPath) || isExcludedFile(uri.fsPath)) {
      return false;
    }
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      return await validateSourceDocument(document, force);
    } catch (err) {
      outputChannel.appendLine(
        `[Error] Failed to validate ${uri.fsPath}: ${err}`,
      );
      return false;
    }
  };

  /**
   * Updates the shared message targets after a scan or source edit. Recheck
   * only their callers, excluding the document already being validated.
   *
   * @param current Path currently being validated, if any.
   * @param opened Source documents already available during a batch scan.
   */
  const refreshFlows = async (
    current?: string,
    opened?: Map<string, vscode.TextDocument>,
  ): Promise<void> => {
    // A newly resolved Kotlin signature can change the bindings of a
    // forwarding call. Propagate those changes before publishing diagnostics.
    do {
      const affected = await projectFlow.resolve(async (types) => {
        const path = current ?? sourceValidationCache.keys().next().value!;
        jars ??= await libraryPaths(vscode.Uri.file(path));
        return libraries.read(jars, types);
      });
      for (const path of affected) {
        if (path !== current) {
          const document = opened?.get(path);
          if (document) {
            await validateSourceDocument(document, true);
          } else {
            await validateSourceUri(vscode.Uri.file(path), true);
          }
        }
      }
    } while (projectFlow.pending);
  };

  /**
   * Rebuilds diagnostics for eligible source files and returns the counts of
   * checked, skipped, and discovered files.
   */
  const validateWorkspaceFiles = async (): Promise<{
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

    const propertyFileGlobs = await refreshProperties();

    if (!propertyFileGlobs.length) {
      sourceValidationCache.clear();
      return { checked: 0, skipped: 0, total: 0 };
    }
    // The reference search includes tests and nonstandard source directories.
    // Keep the narrower search when no unused-key scan is needed.
    const includeReferences = unused.needsScan;
    const [files, kotlin] = await Promise.all([
      includeReferences
        ? vscode.workspace.findFiles("**/*.java", javaScanExcludes)
        : vscode.workspace.findFiles(
            JAVA_INCLUDE_PATTERN,
            JAVA_EXCLUDE_PATTERN,
          ),
      vscode.workspace.workspaceFolders
        ? vscode.workspace.findFiles(KOTLIN_PATTERN, sourceExcludes)
        : [],
    ]);
    unused.kotlinFiles.clear();
    for (const uri of kotlin ?? []) {
      if (uri.fsPath.endsWith(".kt")) {
        unused.kotlinFiles.set(uri.fsPath, uri);
      }
    }

    const found = new Set<string>();
    const opened = new Map<string, vscode.TextDocument>();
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
        const document = await vscode.workspace.openTextDocument(file);
        const updated = await validateSourceDocument(document, true);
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
        outputChannel.appendLine(
          `[Error] Failed to validate ${file.fsPath}: ${err}`,
        );
      }
    }

    for (const cachedPath of Array.from(sourceValidationCache.keys())) {
      if (found.has(cachedPath)) {
        continue;
      }
      sourceValidationCache.delete(cachedPath);
      const staleUri = vscode.Uri.file(cachedPath);
      clearDiagnosticsForUri(staleUri);
      clearValidationTimer(staleUri);
    }

    if (projectFlow.pending) {
      await refreshFlows(undefined, opened);
    }
    await unused.finish(includeReferences ? files : undefined);
    outputChannel.appendLine(
      `✅ Validation completed: ${checked} updated, ${skipped} unchanged (${found.size} source files).`,
    );
    return { checked, skipped, total: found.size };
  };

  /**
   * Reloads property definitions and forces validation of cached source files.
   */
  const revalidateOnPropChange = () => {
    propertyCacheDirty = true;
    return queueValidation(async () => {
      await refreshProperties();
      for (const fsPath of sourceValidationCache.keys()) {
        await validateSourceUri(vscode.Uri.file(fsPath), true);
      }
      if (projectFlow.pending) {
        await refreshFlows();
      }
      await unused.finish();
    });
  };

  /**
   * Schedules validation after the document has been idle for 500 milliseconds.
   *
   * @param doc Source document that changed.
   */
  const scheduleAll = (doc: vscode.TextDocument) => {
    if (
      !isSource(doc) ||
      (isExcludedFile(doc.uri.fsPath) && !unused.tracksSource(doc.uri))
    ) {
      return;
    }
    clearValidationTimer(doc.uri);
    const timer = setTimeout(() => {
      validationTimers.delete(doc.uri.fsPath);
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
      new FilteredDefinitionProvider(new PropertiesDefinitionProvider()),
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
        for (const glob of globs) {
          const found = await vscode.workspace.findFiles(glob);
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

        await revalidateOnPropChange();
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
          const { checked } = await validateWorkspaceFiles();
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

  // Keep editor and disk versions separate until the user saves or discards.
  const editedMessages = new Set<string>();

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

  // Trigger validation on open, change, save, and active-editor switches.
  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument(checkDocument),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges?.length && e.document.uri.scheme === "file") {
        const { document } = e;
        const { uri } = document;
        if (isYamlFile(uri.fsPath) && isMessageFile(uri)) {
          // Coalesce keystrokes before parsing a potentially large document.
          clearValidationTimer(uri);
          validationTimers.set(
            uri.fsPath,
            setTimeout(() => {
              validationTimers.delete(uri.fsPath);
              updateMessage(document);
            }, 500),
          );
          return;
        }
        if (isPropertiesFile(uri)) {
          updateMessage(document);
        }
      }
      scheduleAll(e.document);
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (isSource(doc)) {
        scheduleAll(doc);
        return;
      }
      if (
        doc.languageId === "properties" ||
        doc.uri.fsPath.endsWith(".properties") ||
        isMessageFile(doc.uri)
      ) {
        clearValidationTimer(doc.uri);
        editedMessages.delete(doc.uri.fsPath);
        void revalidateOnPropChange();
      }
    }),
    vscode.window.onDidChangeActiveTextEditor(
      (ed) => ed?.document && checkDocument(ed.document),
    ),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      clearValidationTimer(doc.uri);
      if (editedMessages.delete(doc.uri.fsPath) && isMessageFile(doc.uri)) {
        void revalidateOnPropChange();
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
        w.onDidCreate(revalidateOnPropChange),
        w.onDidChange(revalidateOnPropChange),
        w.onDidDelete(revalidateOnPropChange),
      );
    }
    context.subscriptions.push(...propWatcherDisposables);
  };

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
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
        sourceValidationCache.delete(cacheKey);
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
