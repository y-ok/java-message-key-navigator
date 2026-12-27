import * as vscode from "vscode";
import { messageKeyAt } from "../analysis/inference";
import { addPropertyKeyCommand } from "../settings/messageFiles";
import { undefinedKeyMessage } from "../validation/keyDiagnostics";
import {
  getCustomPatterns,
  getPropertyValue,
  messageFileLabel,
} from "../workspace/catalog";
import { outputChannel } from "../workspace/outputChannel";
import { prepareKotlin } from "../workspace/sourceFiles";

/**
 * Shows the resolved value or an action for a current undefined-key warning.
 */
export class PropertiesHoverProvider implements vscode.HoverProvider {
  constructor(
    private readonly diagnostics?: Pick<vscode.DiagnosticCollection, "get">,
    private readonly prepareDefinitionLookup?: () => Promise<void>,
  ) {}

  /**
   * Offers to add only the missing key under the pointer. A defined key
   * with an empty value does not need another entry.
   *
   * @param document Source document containing the key reference.
   * @param position Cursor position where hover was requested.
   */
  public provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.ProviderResult<vscode.Hover> {
    if (document.uri?.fsPath.endsWith(".kt")) {
      return prepareKotlin().then(() => this.lookup(document, position));
    }
    return this.lookup(document, position);
  }

  /**
   * Resolves a key after the appropriate parser is ready.
   *
   * @param document Current editor document.
   * @param position Cursor over the key.
   */
  private lookup(document: vscode.TextDocument, position: vscode.Position) {
    const path = document.uri?.fsPath;
    const text = document.getText();
    const key = messageKeyAt(
      text,
      getCustomPatterns(text, path),
      document.offsetAt(position),
      path,
    );
    if (!key) {
      return;
    }
    outputChannel.appendLine(`✅ Hover target key: ${key}`);
    const value = getPropertyValue(key);
    if (value === undefined && this.prepareDefinitionLookup) {
      return this.prepareDefinitionLookup().then(() =>
        this.render(document, position, key, getPropertyValue(key)),
      );
    }
    return this.render(document, position, key, value);
  }

  /**
   * Shows the current definition or a matching undefined-key action.
   *
   * @param document Source of the reference.
   * @param position Cursor over the key.
   * @param key Decoded message key.
   * @param value Value after pending changes have been applied.
   */
  private render(
    document: vscode.TextDocument,
    position: vscode.Position,
    key: string,
    value: string | undefined,
  ) {
    if (value === undefined) {
      const warning = this.diagnostics
        ?.get(document.uri)
        ?.find(
          (d) =>
            d.code === "undefinedMessageKey" &&
            d.range.contains(position) &&
            d.message === undefinedKeyMessage(key),
        );
      if (!warning) {
        return;
      }
      // Keep Source text out of the Markdown label and URL delimiters.
      const args = encodeURIComponent(JSON.stringify([key]))
        .replace(/\(/g, "%28")
        .replace(/\)/g, "%29");
      const link = new vscode.MarkdownString(
        `[Add to ${messageFileLabel}](command:${addPropertyKeyCommand}?${args})`,
      );
      Object.assign(link, {
        isTrusted: { enabledCommands: [addPropertyKeyCommand] },
      });
      return new vscode.Hover(link, warning.range);
    }
    if (!value) {
      return;
    }
    if (value.includes("=")) {
      value = "```\n" + value + "\n```";
    }
    outputChannel.appendLine(
      `📢 Displaying hover message: 🔤 Message: ${value}`,
    );
    return new vscode.Hover(new vscode.MarkdownString(value));
  }
}
