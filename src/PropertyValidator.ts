import * as vscode from "vscode";
import { messageKeys, type ValidationTargets } from "./inference";
import { outputChannel } from "./outputChannel";
import { prepareKotlin } from "./source";
import {
  getCustomPatterns,
  hasInvalidMessageFile,
  isPropertyDefined,
  loadPropertyDefinitions,
} from "./utils";

/**
 * Formats the warning shared by validation and the missing-key hover.
 *
 * @param key Decoded message key.
 */
export function undefinedKeyMessage(key: string) {
  return `🚨 Undefined message key: '${key}'`;
}

/**
 * Reports undefined message keys at their literal ranges in the source.
 *
 * @param document Source document to validate.
 * @param diagnostics Diagnostic collection receiving undefined key warnings.
 * @param customGlobs File patterns to use instead of the workspace settings.
 * @param options Reuse loaded definitions and inferred targets during validation.
 */
export async function validateProperties(
  document: vscode.TextDocument,
  diagnostics: vscode.DiagnosticCollection,
  customGlobs: string[] = [],
  options: {
    reloadPropertyDefinitions?: boolean;
    inference?: ValidationTargets;
  } = {},
): Promise<void> {
  outputChannel.appendLine(
    `🔔 validateProperties start: ${JSON.stringify(customGlobs)}`,
  );
  if (options.reloadPropertyDefinitions !== false) {
    await loadPropertyDefinitions(customGlobs);
  }

  // A missing key may be defined in a file that could not be parsed.
  if (hasInvalidMessageFile) {
    diagnostics.set(document.uri, []);
    return;
  }
  const path = document.uri?.fsPath;
  if (path?.endsWith(".kt")) {
    await prepareKotlin();
  }
  const text = options.inference?.text ?? document.getText();
  const patterns = options.inference?.targets ?? getCustomPatterns(text, path);
  const errors: vscode.Diagnostic[] = [];
  outputChannel.appendLine("🔍 Starting properties validation...");

  for (const { value: key, start, end } of messageKeys(text, patterns, path)) {
    if (isPropertyDefined(key)) {
      continue;
    }
    const diag = new vscode.Diagnostic(
      new vscode.Range(document.positionAt(start), document.positionAt(end)),
      undefinedKeyMessage(key),
      vscode.DiagnosticSeverity.Warning,
    );
    diag.code = "undefinedMessageKey";
    errors.push(diag);
    outputChannel.appendLine(`❌ Undefined key detected: ${key}`);
  }

  diagnostics.set(document.uri, errors);
  outputChannel.appendLine(
    `✅ Properties validation completed: ${errors.length} errors`,
  );
}
