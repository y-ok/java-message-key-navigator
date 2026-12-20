import * as vscode from "vscode";
import { messageKeyAt } from "./inference";
import { outputChannel } from "./outputChannel";
import { getCustomPatterns, getPropertyValue } from "./utils";

/**
 * Shows the resolved property value when hovering a supported message key.
 */
export class PropertiesHoverProvider implements vscode.HoverProvider {
  /**
   * Returns the cached message for the key under the cursor. Missing keys and
   * empty values produce no hover content.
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
