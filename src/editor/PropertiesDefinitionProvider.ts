import * as vscode from "vscode";
import { messageKeyAt } from "../analysis/inference";
import {
  findPropertyLocation,
  getCustomPatterns,
  loadPropertyDefinitions,
} from "../workspace/catalog";
import { outputChannel } from "../workspace/outputChannel";
import { prepareKotlin } from "../workspace/sourceFiles";

/**
 * Resolves a message key reference to the matching entry in a properties file.
 */
export class PropertiesDefinitionProvider implements vscode.DefinitionProvider {
  /**
   * Uses the workspace index maintained by the extension's file watchers.
   * Standalone callers without watchers must load the configured files.
   *
   * @param ensureDefinitions Waits for pending changes to the message index.
   */
  constructor(
    private readonly ensureDefinitions: () => Promise<unknown> = () =>
      loadPropertyDefinitions(),
  ) {}

  /**
   * Returns the first definition of the key under the cursor, or `null`
   * if no definition is found.
   *
   * @param document Source document containing the key reference.
   * @param position Cursor position where definition lookup was requested.
   */
  public async provideDefinition(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): Promise<vscode.Location | null> {
    outputChannel.appendLine("🔍 Executing DefinitionProvider...");

    await this.ensureDefinitions();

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
