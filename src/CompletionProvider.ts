import * as vscode from "vscode";
import {
  inferAnnotationTargets,
  inferMethodPatterns,
  matchesInferredCompletionContext,
} from "./inference";
import { propertyKeyIndex } from "./propertyKeyIndex";
import { prepareKotlin } from "./source";
import { getAllPropertyKeys, getPropertyValue } from "./utils";

/**
 * Provides message key completions in Java and Kotlin calls and annotations.
 */
export class MessageKeyCompletionProvider
  implements vscode.CompletionItemProvider
{
  /**
   * Returns matching keys for a supported argument or annotation attribute. The
   * unfinished key is excluded when inferring the surrounding context.
   *
   * @param document Source document being edited.
   * @param position Caret position where completion was requested.
   */
  async provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
  ) {
    const path = document.uri?.fsPath;
    if (path?.endsWith(".kt")) {
      await prepareKotlin();
    }
    const text = document.getText();
    const line = document.lineAt(position).text;
    const before = line.substring(0, position.character);
    const input = before.match(/["']([^"']*)$/)?.[1] ?? "";
    const offset = document.offsetAt(position);
    const prefix = text.slice(0, offset);

    // Ignore the unfinished key when inferring custom targets. Otherwise a
    // partially typed value followed by an auto-closed quote counts as a miss.
    const suffix = line.slice(position.character).split(/["']/, 1)[0];
    const context =
      prefix.slice(0, offset - input.length) +
      text.slice(offset + suffix.length);
    const definedKeys = propertyKeyIndex(getAllPropertyKeys);
    const inferredMethods = inferMethodPatterns(context, definedKeys, path);
    const inferredAnnotations = inferAnnotationTargets(
      context,
      definedKeys,
      path,
    );
    const matchesPattern = matchesInferredCompletionContext(
      prefix,
      inferredMethods,
      inferredAnnotations,
      context,
      definedKeys,
      path,
    );

    if (!matchesPattern) {
      return undefined;
    }

    return generateCompletionItems(input);
  }
}

/**
 * Builds suggestions for keys containing the input text, ignoring case. Each
 * suggestion displays the property value and inserts only the key.
 *
 * @param input Partial key to match, or an empty string to include all keys.
 */
function generateCompletionItems(input: string): vscode.CompletionItem[] {
  const keys = getAllPropertyKeys();
  const filteredKeys = input
    ? keys.filter((key) => key.toLowerCase().includes(input.toLowerCase()))
    : keys;

  return filteredKeys.map((key) => {
    const value = getPropertyValue(key);
    const item = new vscode.CompletionItem(
      `${key} - ${value}`,
      vscode.CompletionItemKind.Value,
    );
    item.insertText = key;
    item.documentation = new vscode.MarkdownString(`**${key}**\n\n${value}`);
    return item;
  });
}
