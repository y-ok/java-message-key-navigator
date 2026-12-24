import * as vscode from "vscode";
import {
  addPropertyKeyCommand,
  getPropertyFileGlobs,
} from "../settings/messageFiles";
import { manageIgnoredKeys } from "../settings/messageKeyUsageSettings";
import { type DefinitionChanges } from "../validation/definitionChanges";
import { type ValidationSession } from "../validation/session";
import { validateWorkspaceFiles } from "../validation/workspaceScan";
import { addPropertyKey, messageFileLabel } from "../workspace/catalog";
import { searchMessageFiles } from "../workspace/messageSearch";
import { isMessagePath } from "../workspace/sourceFiles";
import { MessageKeyUsageActions } from "./MessageKeyUsageActions";

/**
 * Registers commands, keeping the ignore confirmation outside the validation queue.
 *
 * @param context Lifetime of the registrations.
 * @param session Workspace state for command execution.
 * @param changes Batch handler for successful or cancelled writes.
 * @param actions Token-bound warning operations.
 */
export function registerCommands(
  context: vscode.ExtensionContext,
  session: ValidationSession,
  changes: DefinitionChanges,
  actions: MessageKeyUsageActions,
) {
  const { unused, scheduler } = session;
  const { revalidateOnPropChange } = changes;
  context.subscriptions.push(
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
      MessageKeyUsageActions.deleteCommand,
      (token: unknown) =>
        scheduler.enqueue(() => actions.handleHover("delete", token)),
    ),
    vscode.commands.registerCommand(
      MessageKeyUsageActions.ignoreCommand,
      async (token: unknown) => {
        // Let file events continue to run while the confirmation is open.
        await scheduler.idle;
        await actions.handleHover("ignore", token);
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
        await scheduler.enqueue(async () => {
          const { checked } = await validateWorkspaceFiles(session, true);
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
}
