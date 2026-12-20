import * as vscode from "vscode";
import { messageKeyAt } from "./inference";
import { outputChannel } from "./outputChannel";
import { prepareKotlin } from "./source";
import {
  findPropertyLocation,
  getCustomPatterns,
  loadPropertyDefinitions,
} from "./utils";

/**
 * Resolves a message key reference to the matching entry in a properties file.
 */
export class PropertiesDefinitionProvider implements vscode.DefinitionProvider {
  /**
   * Refreshes the property cache and returns the first definition of the key
   * under the cursor, or `null` if no definition is found.
   *
   * @param document Source document containing the key reference.
   * @param position Cursor position where definition lookup was requested.
   */
  public async provideDefinition(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): Promise<vscode.Location | null> {
    outputChannel.appendLine("🔍 Executing DefinitionProvider...");

    // Refresh the cache using the configured propertyFileGlobs.
    const customProps = vscode.workspace
      .getConfiguration("java-message-key-navigator")
      .get<string[]>("propertyFileGlobs", []);
    await loadPropertyDefinitions(customProps);

    const path = document.uri?.fsPath;
    if (path?.endsWith(".kt")) {
      await prepareKotlin();
    }
    const text = document.getText();
    const key = messageKeyAt(
      text,
      getCustomPatterns(text, path),
      document.offsetAt(position),
      path,
    );
    if (!key) {
      return null;
    }
    outputChannel.appendLine(`✅ Jump target key: ${key}`);
    const loc = await findPropertyLocation(key, true);
    if (!loc) {
      outputChannel.appendLine(`❌ Definition not found: ${key}`);
      return null;
    }
    outputChannel.appendLine(
      `🚀 Jump destination: ${loc.filePath}:${loc.range.start.line + 1}`,
    );
    return new vscode.Location(vscode.Uri.file(loc.filePath), loc.range);
  }
}
