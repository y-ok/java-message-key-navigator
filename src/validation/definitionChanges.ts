import * as vscode from "vscode";
import { projectFlow } from "../analysis/ProjectFlow";
import { isCurrentMessageFile, messageChange } from "../workspace/catalog";
import { messageFormatComparison } from "./placeholders";
import { type ValidationSession } from "./session";

export type DefinitionChanges = ReturnType<typeof createDefinitionChanges>;

/**
 * Coalesces file notifications and rechecks callers of changed definitions.
 *
 * @param session Services sharing the current selection and source state.
 * @param propDiagnostics Missing-key diagnostics that may be hidden by invalid YAML.
 */
export function createDefinitionChanges(
  session: ValidationSession,
  propDiagnostics: vscode.DiagnosticCollection,
) {
  const { scheduler, selection, source, unused } = session;
  const { refreshProperties } = selection;
  const {
    resolveFlows,
    sourceValidationCache,
    validateSourceUri,
    refreshFlows,
  } = source;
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
    if (uri && selection.files.has(uri.fsPath)) {
      batch.paths.add(uri.fsPath);
    } else {
      batch.rescan = true;
    }
    if (pendingChanges) {
      return scheduler.idle;
    }
    pendingChanges = batch;
    return scheduler.enqueue(async () => {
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
      const hadFiles = selection.files.size > 0;
      selection.invalidate();
      const globs = await refreshProperties(
        batch.rescan ? undefined : batch.paths,
      );

      const affected = new Set(projectFlow.pending ? await resolveFlows() : []);
      // If neither search resolved the notified file, retain the conservative
      // refresh for workspaces with no known selection.
      const unresolved = !hadFiles && !selection.files.size;
      const sameFormat = messageFormatComparison();
      for (const [path, source] of sourceValidationCache) {
        // Pending source edits can invalidate a cached warning's position.
        const pending = scheduler.pending.has(path);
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

  return {
    revalidateOnPropChange,
    get pending() {
      return !!pendingChanges || selection.dirty;
    },
  };
}
