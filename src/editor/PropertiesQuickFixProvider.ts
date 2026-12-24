import * as vscode from "vscode";
import { messageKeyAt } from "../analysis/inference";
import { decodeString } from "../analysis/literals";
import { addPropertyKeyCommand } from "../settings/messageFiles";
import { getCustomPatterns, messageFileLabel } from "../workspace/catalog";
import { outputChannel } from "../workspace/outputChannel";
import { prepareKotlin } from "../workspace/sourceFiles";

/**
 * Offers quick fixes for diagnostics related to missing properties entries.
 */
export class PropertiesQuickFixProvider implements vscode.CodeActionProvider {
  public static readonly providedCodeActionKinds = [
    vscode.CodeActionKind.QuickFix,
  ];

  /**
   * Creates a quick fix that inserts the missing key into a properties file.
   *
   * @param document Source document that reported the undefined key.
   * @param range Cursor position or selection requested by VS Code.
   * @param context Code-action context including active diagnostics.
   */
  public async provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range,
    context: vscode.CodeActionContext,
  ): Promise<vscode.CodeAction[]> {
    // VS Code can request fixes for an empty selection or multiple warnings.
    const byKey = new Map<string, vscode.Diagnostic[]>();
    for (const diagnostic of context.diagnostics) {
      if (
        diagnostic.code !== "undefinedMessageKey" ||
        !diagnostic.range.intersection(range)
      ) {
        continue;
      }
      let key: string | undefined;
      const path = document.uri?.fsPath;
      const kotlin = path?.endsWith(".kt");
      if (kotlin) {
        await prepareKotlin();
      }
      // The range may contain a constant name, a concatenation or escaped
      // delimiters. Resolve it through the same syntax as the diagnostic.
      if (kotlin || path?.endsWith(".java")) {
        const source = document.getText();
        key = messageKeyAt(
          source,
          getCustomPatterns(source, path),
          document.offsetAt(diagnostic.range.start),
          path,
        );
      } else {
        key = decodeString(
          document.getText(diagnostic.range).replace(/^"(.+)"$/, "$1"),
        );
      }
      if (!key) {
        continue;
      }
      const warnings = byKey.get(key) ?? [];
      warnings.push(diagnostic);
      byKey.set(key, warnings);
    }

    return Array.from(byKey, ([key, diagnostics]) => {
      outputChannel.appendLine(`🔍 Undefined key: ${key}`);
      const title = `💾 Add "${key}" to ${messageFileLabel}`;
      const action = new vscode.CodeAction(
        title,
        vscode.CodeActionKind.QuickFix,
      );
      action.diagnostics = diagnostics;
      action.command = {
        command: addPropertyKeyCommand,
        title,
        arguments: [key],
      };
      outputChannel.appendLine(`✅ Quick fix added: ${title}`);
      return action;
    });
  }
}
