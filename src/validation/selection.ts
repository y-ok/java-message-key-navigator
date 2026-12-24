import * as vscode from "vscode";
import { projectFlow } from "../analysis/ProjectFlow";
import { getPropertyFileGlobs } from "../settings/messageFiles";
import type { MessageKeyUsageDiagnostics } from "../keyUsage/MessageKeyUsageDiagnostics";
import {
  loadPropertyDefinitions,
  resolvePropertyFiles,
} from "../workspace/catalog";

export type Selection = ReturnType<typeof createSelection>;

/**
 * Maintains the priority order and membership of configured files.
 *
 * @param initialPropertyFileGlobs Configured patterns at activation.
 * @param definitions Definitions discovered before provider registration.
 * @param duplicateDiagnostics Duplicate and YAML diagnostics.
 * @param unused Consumer of new definition ranges.
 */
export function createSelection(
  initialPropertyFileGlobs: string[],
  definitions: Awaited<ReturnType<typeof loadPropertyDefinitions>>,
  duplicateDiagnostics: vscode.DiagnosticCollection,
  unused: Pick<MessageKeyUsageDiagnostics, "setDefinitions">,
) {
  /**
   * Builds an order-sensitive signature for the property file patterns.
   *
   * @param globs Property file patterns in configuration order.
   */
  const toGlobSignature = (globs: string[]): string => globs.join("\u0000");
  let selectedFiles = new Map(
    [...definitions.keys()].map((uri) => [uri.fsPath, uri]),
  );
  let propertyCacheDirty = false;
  let propertyGlobSignature = toGlobSignature(initialPropertyFileGlobs);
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

  return {
    refreshProperties,
    get files(): ReadonlyMap<string, vscode.Uri> {
      return selectedFiles;
    },
    get dirty() {
      return propertyCacheDirty;
    },
    invalidate() {
      propertyCacheDirty = true;
    },
    reset() {
      propertyCacheDirty = true;
      propertyGlobSignature = "";
    },
  };
}
