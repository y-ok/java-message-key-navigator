import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { ignoreUnusedKey } from "../settings/messageKeyUsageSettings";
import {
  openFiles,
  unusedMessage,
  type MessageKeyUsageDiagnostics,
} from "../keyUsage/MessageKeyUsageDiagnostics";
import { messageKeyRanges } from "../workspace/catalog";
type PendingAction = {
  delete: string;
  ignore?: string;
  key: string;
  version: number;
  warning: vscode.Diagnostic;
};

/**
 * Renders a decoded key as a single inline code span. A delimiter longer
 * than any run of backticks keeps Markdown in the key literal.
 *
 * @param key Message key shown beside the hover actions.
 */
function inlineKey(key: string) {
  const label = key.replace(/[\t\n\f\r]/g, (char) =>
    JSON.stringify(char).slice(1, -1),
  );
  let width = 1;
  for (const [run] of label.matchAll(/`+/g)) {
    width = Math.max(width, run.length + 1);
  }
  const delimiter = "`".repeat(width);
  const padding = /^`|`$/.test(label) ? " " : "";
  return `${delimiter}${padding}${label}${padding}${delimiter}`;
}

/**
 * Applies one-time actions only to current warnings on the original document.
 */
export class MessageKeyUsageActions
  implements vscode.CodeActionProvider, vscode.HoverProvider
{
  static readonly deleteCommand =
    "java-message-key-navigator.deleteUnusedMessageKey";
  static readonly ignoreCommand =
    "java-message-key-navigator.ignoreUnusedMessageKey";
  private readonly hoverLinks = new WeakMap<
    vscode.TextDocument,
    PendingAction
  >();
  private readonly quickFixes = new WeakMap<
    vscode.TextDocument,
    PendingAction
  >();
  private canHideHover?: boolean;

  constructor(
    private readonly unused: Pick<
      MessageKeyUsageDiagnostics,
      "activeFile" | "currentWarning" | "refreshPendingSources" | "tracksSource"
    >,
  ) {}
  /**
   * Checks the current warning and source spelling before removing the
   * definition, including any continuation lines.
   *
   * @param document Properties editor containing the definition.
   * @param warning Warning selected through the hover or quick fix.
   */
  private deletionFor(
    document: vscode.TextDocument,
    warning: vscode.Diagnostic,
  ) {
    if (
      !this.unused.currentWarning(document.uri, warning.range, warning.message)
    ) {
      return;
    }
    const keys = messageKeyRanges(document);
    for (const [key, entry] of keys) {
      if (
        !entry.readOnly &&
        entry.range.isEqual(warning.range) &&
        warning.message === unusedMessage(key)
      ) {
        const edit = new vscode.WorkspaceEdit();
        const range =
          entry.commentStart === undefined
            ? new vscode.Range(
                document.lineAt(entry.range.start.line).range.start,
                document.lineAt(entry.lastLine).rangeIncludingLineBreak.end,
              )
            : new vscode.Range(
                entry.range.start,
                new vscode.Position(entry.lastLine, entry.commentStart),
              );
        edit.delete(document.uri, range);
        return { key, edit };
      }
    }
  }

  /**
   * Shows the key with separate one-time tokens for Delete and Ignore.
   * Neither command accepts a key or file path from the Markdown.
   *
   * @param document Properties editor under the pointer.
   * @param position Position where the hover was requested.
   */
  provideHover(document: vscode.TextDocument, position: vscode.Position) {
    const file = this.unused.activeFile(document.uri.fsPath);
    if (!file) {
      return;
    }
    for (const [key, { range, readOnly }] of file.keys) {
      if (!range.contains(position)) {
        continue;
      }
      const warning = this.unused.currentWarning(
        document.uri,
        range,
        unusedMessage(key),
      );
      if (!warning) {
        return;
      }
      const actions = {
        delete: randomUUID(),
        ignore: randomUUID(),
        key,
        version: document.version,
        warning,
      };
      this.hoverLinks.set(document, actions);
      const { deleteCommand, ignoreCommand } = MessageKeyUsageActions;
      const link = new vscode.MarkdownString(
        [
          inlineKey(key),
          !readOnly &&
            `[Delete](command:${deleteCommand}?${encodeURIComponent(JSON.stringify([actions.delete]))})`,
          `[Ignore](command:${ignoreCommand}?${encodeURIComponent(JSON.stringify([actions.ignore]))})`,
        ]
          .filter(Boolean)
          .join("\u2003"),
      );
      // The bundled VS Code typings predate per-command Markdown trust.
      Object.assign(link, {
        isTrusted: { enabledCommands: [deleteCommand, ignoreCommand] },
      });
      return new vscode.Hover(link, range);
    }
  }

  /**
   * Resolves an action against the original open document. Account for source
   * edits still waiting for debounced validation before acting on the warning.
   *
   * @param action Hover link that was clicked.
   * @param token Single-use identifier for this action.
   */
  async handleHover(action: "delete" | "ignore", token: unknown) {
    const files = openFiles();
    for (const document of files) {
      const actions =
        action === "delete" && this.quickFixes.get(document)?.delete === token
          ? this.quickFixes
          : this.hoverLinks;
      const link = actions.get(document);
      if (!link || link[action] !== token) {
        continue;
      }
      actions.delete(document);
      if (document.version !== link.version) {
        return;
      }
      if (action === "ignore") {
        const isCurrent = () => {
          this.unused.refreshPendingSources(openFiles());
          return (
            !document.isClosed &&
            document.version === link.version &&
            !!this.unused.currentWarning(
              document.uri,
              link.warning.range,
              link.warning.message,
            )
          );
        };
        if (!isCurrent() || !(await ignoreUnusedKey(link.key, isCurrent))) {
          return;
        }
      } else {
        this.unused.refreshPendingSources(files);
        const deletion = this.deletionFor(document, link.warning);
        if (!deletion || !(await vscode.workspace.applyEdit(deletion.edit))) {
          return;
        }
      }
      // Older VS Code releases do not provide an action to hide the hover.
      const hideHover = "editor.action.hideHover";
      this.canHideHover ??= (await vscode.commands.getCommands(true)).includes(
        hideHover,
      );
      if (this.canHideHover) {
        await vscode.commands.executeCommand(hideHover);
      }
      return;
    }
  }

  /**
   * Offers a single, undoable editor change for a current unused-key warning.
   *
   * @param document Selected properties file.
   * @param range Location where the quick fix was requested.
   * @param context Diagnostics reported for that location.
   */
  provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range,
    context: vscode.CodeActionContext,
  ) {
    const warning = context.diagnostics.find(
      (diagnostic) =>
        diagnostic.code === "unusedMessageKey" &&
        diagnostic.range.intersection(range),
    );
    if (!warning) {
      return [];
    }
    const files = openFiles();
    this.unused.refreshPendingSources(files);
    const deletion = this.deletionFor(document, warning);
    if (!deletion) {
      return [];
    }
    const action = new vscode.CodeAction(
      `Delete unused message key '${deletion.key}'`,
      vscode.CodeActionKind.QuickFix,
    );
    action.diagnostics = [warning];
    // An open source can gain a reference while the quick-fix menu is open.
    // In that case defer the edit until the command rechecks the warning.
    if (files.some((file) => this.unused.tracksSource(file.uri))) {
      const token = randomUUID();
      this.quickFixes.set(document, {
        delete: token,
        version: document.version,
        warning,
        key: deletion.key,
      });
      action.command = {
        command: MessageKeyUsageActions.deleteCommand,
        title: action.title,
        arguments: [token],
      };
    } else {
      action.edit = deletion.edit;
    }
    return [action];
  }
}
