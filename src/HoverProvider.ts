import * as vscode from "vscode";
import { messageKeyAt } from "./inference";
import { addPropertyKeyCommand } from "./messageFiles";
import { outputChannel } from "./outputChannel";
import { undefinedKeyMessage } from "./PropertyValidator";
import { getCustomPatterns, getPropertyValue, messageFileLabel } from "./utils";

/**
 * Shows the resolved value or an action for a current undefined-key warning.
 */
export class PropertiesHoverProvider implements vscode.HoverProvider {
  constructor(
    private readonly diagnostics?: Pick<vscode.DiagnosticCollection, "get">,
  ) {}

  /**
   * Offers to add only the missing key under the pointer. A defined key
   * with an empty value does not need another entry.
   *
   * @param document Java document containing the key reference.
   * @param position Cursor position where hover was requested.
   */
  public provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.ProviderResult<vscode.Hover> {
    const text = document.getText();
    const key = messageKeyAt(
      text,
      getCustomPatterns(text),
      document.offsetAt(position),
    );
    if (!key) {
      return;
    }
    outputChannel.appendLine(`✅ Hover target key: ${key}`);
    let value = getPropertyValue(key);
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
      // Keep Java text out of the Markdown label and URL delimiters.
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
