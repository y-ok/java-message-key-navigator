import * as vscode from "vscode";
import {
  inferAnnotationTargets,
  inferMethodPatterns,
  matchesInferredCompletionContext,
} from "../analysis/inference";
import { decodeString } from "../analysis/literals";
import { propertyKeyIndex } from "../definitions/propertyKeyIndex";
import { getAllPropertyKeys, getPropertyValue } from "../workspace/catalog";
import { prepareKotlin } from "../workspace/sourceFiles";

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
    const kotlin = !!path?.endsWith(".kt");
    if (kotlin) {
      await prepareKotlin();
    }
    const line = document.lineAt(position).text;
    const literal = keyLiteral(line, position.character);
    if (!literal) {
      return;
    }
    const { start, end, raw } = literal;
    const typed = line.slice(start, position.character);
    const input = raw ? typed : decodeString(typed);
    const text = document.getText();
    const offset = document.offsetAt(position);
    const from = offset - typed.length;
    // Clear the whole key, including the unedited suffix after the caret.
    const prefix = text.slice(0, from);
    const context = prefix + text.slice(from + end - start);
    const definedKeys = propertyKeyIndex(getAllPropertyKeys);
    const inferredMethods = inferMethodPatterns(context, definedKeys, path);
    const inferredAnnotations = inferAnnotationTargets(
      context,
      definedKeys,
      path,
    );
    const matchesPattern = matchesInferredCompletionContext(
      prefix + input,
      inferredMethods,
      inferredAnnotations,
      context,
      definedKeys,
      path,
      from - 1,
    );

    if (!matchesPattern) {
      return undefined;
    }

    const range = new vscode.Range(
      new vscode.Position(position.line, start),
      new vscode.Position(position.line, end),
    );
    const validation = matchesPattern === "validation";
    if (
      validation &&
      !/^(?:\{[^{}\\]*\}?|[^{}\\\s]*\}?)$/.test(line.slice(start, end))
    ) {
      return;
    }
    const query = validation ? input.replace(/^\{|\}$/g, "") : input;
    return generateCompletionItems(query, range, kotlin, raw, validation);
  }
}

/**
 * Finds the editable part of a literal, including an unfinished one. VS Code
 * requires a completion edit to stay on the line that contains the caret.
 *
 * @param line Current editor line.
 * @param caret UTF-16 column inside the literal.
 */
function keyLiteral(line: string, caret: number) {
  const literals =
    /"""((?:(?!""").)*)(?:""")?|"((?:\\.|[^"\\])*\\?)"?|'((?:\\.|[^'\\])*\\?)'?/g;
  for (const match of line.matchAll(literals)) {
    const raw = match[1] !== undefined;
    const start = match.index! + (raw ? 3 : 1);
    const end = start + (match[1] ?? match[2] ?? match[3]).length;
    if (start <= caret && caret <= end) {
      return { start, end, raw };
    }
  }
}

/**
 * Preserves the key's value in regular strings and Kotlin raw strings.
 *
 * @param key Decoded message key.
 * @param kotlin Whether the document uses Kotlin string templates.
 * @param raw Whether the surrounding quotes are triple quotes.
 */
function spellKey(key: string, kotlin: boolean, raw: boolean) {
  if (kotlin && raw) {
    return key.replace(
      /[$"\r\n]/g,
      (ch) => "$" + "{'" + JSON.stringify(ch).slice(1, -1) + "'}",
    );
  }
  if (kotlin) {
    return key.replace(/["\\$\p{Cc}]/gu, (ch) => {
      if (ch === "$") {
        return "\\$";
      }
      // Kotlin does not have a short escape for form feed.
      return ch === "\f" ? "\\u000c" : JSON.stringify(ch).slice(1, -1);
    });
  }
  return JSON.stringify(key).slice(1, -1);
}

/**
 * Builds suggestions for keys containing the input text, ignoring case. Each
 * suggestion displays the property value and replaces the whole literal content.
 *
 * @param input Partial key to match, or an empty string to include all keys.
 * @param range Entire key between the surrounding quotes.
 * @param kotlin Whether to escape Kotlin template expressions.
 * @param raw Whether this is a triple-quoted literal.
 * @param validation Wrap the key in Bean Validation delimiters.
 */
function generateCompletionItems(
  input: string,
  range: vscode.Range,
  kotlin: boolean,
  raw: boolean,
  validation: boolean,
): vscode.CompletionItem[] {
  const keys = getAllPropertyKeys();
  const query = input.toLowerCase();
  const filteredKeys =
    !validation && !query
      ? keys
      : keys.filter(
          (key) =>
            (!validation || !/[{}]/.test(key)) &&
            (!query || key.toLowerCase().includes(query)),
        );

  return filteredKeys.map((key) => {
    const value = getPropertyValue(key);
    const item = new vscode.CompletionItem(
      `${key} - ${value}`,
      vscode.CompletionItemKind.Value,
    );
    item.insertText = spellKey(validation ? "{" + key + "}" : key, kotlin, raw);
    item.filterText = item.insertText;
    item.range = range;
    item.documentation = new vscode.MarkdownString(`**${key}**\n\n${value}`);
    return item;
  });
}
