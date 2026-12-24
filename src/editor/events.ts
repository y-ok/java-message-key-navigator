import * as vscode from "vscode";
import { isYamlFile } from "../definitions/yamlMessages";
import {
  getPropertyFileGlobs,
  isPropertiesFile,
} from "../settings/messageFiles";
import { type DefinitionChanges } from "../validation/definitionChanges";
import { type ValidationSession } from "../validation/session";
import {
  isExcludedFile,
  isMessageFile,
  updateMessageDocument,
  updatePropertyValue,
} from "../workspace/catalog";
import { outputChannel } from "../workspace/outputChannel";
import { isSource } from "../workspace/sourceFiles";

/**
 * Connects live editor buffers to preview and validation callbacks.
 *
 * @param session Workspace services shared with file watchers.
 * @param changes Handler for saved or discarded message edits.
 */
export function createEditorEvents(
  session: ValidationSession,
  changes: DefinitionChanges,
) {
  const {
    selection,
    source,
    scheduler,
    unused,
    editedSources,
    editedMessages,
  } = session;
  const { validateSourceDocument, sources, sourceValidationCache } = source;
  const { revalidateOnPropChange } = changes;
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
    scheduler.schedule(doc.uri, 500, () => {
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
    });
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
    if (changes.pending) {
      await scheduler.idle;
    }
    for (const document of scheduler.pendingMessages.values()) {
      scheduler.cancel(document.uri);
      updateMessage(document);
    }
  };
  /**
   * Checks selected message files by path, including editors using another
   * language mode. Wait for any in-progress workspace scan before publishing.
   *
   * @param document Document opened or brought to the foreground.
   */
  const checkDocument = (document: vscode.TextDocument) => {
    if (isPropertiesFile(document.uri)) {
      return scheduler.enqueue(async () => {
        if (!document.isClosed && unused.updateProperties(document)) {
          await unused.finish();
        }
      });
    }
    scheduleAll(document);
  };

  const register = (context: vscode.ExtensionContext) => {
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
              scheduler.cancel(uri);
              updateMessage(document);
              return;
            }
            if (
              !yaml &&
              !scheduler.pendingMessages.has(uri.fsPath) &&
              e.contentChanges.length === 1 &&
              updatePropertyValue(document, change)
            ) {
              editedMessages.add(uri.fsPath);
              return;
            }
            // Coalesce structural edits until the user pauses typing.
            scheduler.schedule(
              uri,
              yaml ? 500 : 150,
              () => updateMessage(document),
              document,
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
          selection.files.has(doc.uri.fsPath) ||
          (!selection.files.size &&
            !vscode.workspace.workspaceFolders?.length &&
            getPropertyFileGlobs().some((glob) =>
              doc.uri.fsPath.replace(/\\/g, "/").endsWith("/" + glob),
            ))
        ) {
          scheduler.cancel(doc.uri);
          editedMessages.delete(doc.uri.fsPath);
          return revalidateOnPropChange(doc.uri);
        }
      }),
      vscode.window.onDidChangeActiveTextEditor(
        (ed) => ed?.document && checkDocument(ed.document),
      ),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        scheduler.cancel(doc.uri);
        const path = doc.uri.fsPath;
        if (editedSources.delete(path)) {
          // Revert can be followed by close before the typing timer runs.
          // A still-dirty editor must never supply the last saved contents.
          unused.invalidateSource(doc.uri);
          return scheduler.enqueue(async () => {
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
  };
  return { checkDocument, prepareDefinitionLookup, register };
}
