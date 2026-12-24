import * as vscode from "vscode";
import { projectFlow } from "./analysis/ProjectFlow";
import { MessageKeyUsageActions } from "./editor/MessageKeyUsageActions";
import { registerCommands } from "./editor/commands";
import { createEditorEvents } from "./editor/events";
import { registerProviders } from "./editor/providers";
import { registerWatchers } from "./editor/watchers";
import { getPropertyFileGlobs } from "./settings/messageFiles";
import { MessageKeyUsageDiagnostics } from "./keyUsage/MessageKeyUsageDiagnostics";
import { ValidationScheduler } from "./validation/ValidationScheduler";
import { createDefinitionChanges } from "./validation/definitionChanges";
import { createSelection } from "./validation/selection";
import { type ValidationSession } from "./validation/session";
import { createSourceValidation } from "./validation/sourceValidation";
import { validateWorkspaceFiles } from "./validation/workspaceScan";
import { loadPropertyDefinitions } from "./workspace/catalog";
import {
  initializeOutputChannel,
  outputChannel,
} from "./workspace/outputChannel";

/**
 * Activates the extension and registers providers, commands, and validators.
 *
 * @param context Extension context used to register subscriptions.
 */
export async function activate(context: vscode.ExtensionContext) {
  initializeOutputChannel();

  const initialPropertyFileGlobs = getPropertyFileGlobs();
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
  const scheduler = new ValidationScheduler();
  context.subscriptions.push(scheduler);
  const unused = new MessageKeyUsageDiagnostics(scheduler.pending);
  context.subscriptions.push(unused.diagnostics);
  unused.setDefinitions(definitions);
  projectFlow.reset();
  projectFlow.setDefinitions(definitions);
  outputChannel.appendLine("✅ Java Message Key Navigator is now active");

  const selection = createSelection(
    initialPropertyFileGlobs,
    definitions,
    duplicateDiagnostics,
    unused,
  );
  const source = createSourceValidation(
    selection,
    unused,
    scheduler.pending,
    propDiagnostics,
    phDiagnostics,
  );
  const session: ValidationSession = {
    source,
    selection,
    scheduler,
    unused,
    editedSources: new Set(),
    editedMessages: new Set(),
  };
  const changes = createDefinitionChanges(session, propDiagnostics);
  const editors = createEditorEvents(session, changes);
  const actions = new MessageKeyUsageActions(unused);
  registerProviders(
    context,
    actions,
    propDiagnostics,
    editors.prepareDefinitionLookup,
  );
  registerCommands(context, session, changes, actions);
  editors.register(context);
  registerWatchers(context, session, changes, initialPropertyFileGlobs);

  // Warm the validation cache when a workspace is already open.
  if (vscode.workspace.workspaceFolders?.length) {
    void scheduler.enqueue(async () => {
      await validateWorkspaceFiles(session);
      outputChannel.appendLine("✅ Java validation cache warmed up.");
    });
  }

  // Validate the active editor immediately when one is already open.
  if (vscode.window.activeTextEditor) {
    void editors.checkDocument(vscode.window.activeTextEditor.document);
  }
}
