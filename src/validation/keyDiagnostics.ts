import * as vscode from "vscode";
import { messageKeys, type ValidationTargets } from "../analysis/inference";
import {
  getCustomPatterns,
  hasInvalidMessageFile,
  isPropertyDefined,
  loadPropertyDefinitions,
  type messageSnapshot,
} from "../workspace/catalog";
import { outputChannel } from "../workspace/outputChannel";
import { prepareKotlin, type SourceDocument } from "../workspace/sourceFiles";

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
 * @returns Undefined-key warnings, including ones temporarily hidden by invalid YAML.
 */
export async function validateProperties(
  document: SourceDocument,
  diagnostics: vscode.DiagnosticCollection,
  customGlobs: string[] = [],
  options: {
    reloadPropertyDefinitions?: boolean;
    batch?: boolean;
    inference?: ValidationTargets;
    snapshot?: ReturnType<typeof messageSnapshot>;
  } = {},
): Promise<vscode.Diagnostic[]> {
  if (!options.batch) {
    outputChannel.appendLine(
      `🔔 validateProperties start: ${JSON.stringify(customGlobs)}`,
    );
  }
  if (options.reloadPropertyDefinitions !== false) {
    await loadPropertyDefinitions(customGlobs);
  }

  const path = document.uri?.fsPath;
  if (!options.inference && path?.endsWith(".kt")) {
    await prepareKotlin();
  }
  const text = options.inference?.text ?? document.getText();
  const patterns = options.inference?.targets ?? getCustomPatterns(text, path);
  // Keep the candidates even while a malformed YAML file may contain the key.
  const hidden = options.snapshot?.invalid ?? hasInvalidMessageFile;
  const errors: vscode.Diagnostic[] = [];
  if (!options.batch) {
    outputChannel.appendLine("🔍 Starting properties validation...");
  }

  for (const reference of messageKeys(text, patterns, path)) {
    const { value: key, start, end } = reference;
    if (reference.allowMissing || isPropertyDefined(key)) {
      continue;
    }
    const diag = new vscode.Diagnostic(
      new vscode.Range(document.positionAt(start), document.positionAt(end)),
      undefinedKeyMessage(key),
      vscode.DiagnosticSeverity.Warning,
    );
    diag.code = "undefinedMessageKey";
    errors.push(diag);
    if (!hidden) {
      outputChannel.appendLine(`❌ Undefined key detected: ${key}`);
    }
  }

  const visible = hidden ? [] : errors;
  diagnostics.set(document.uri, visible);
  if (!options.batch) {
    outputChannel.appendLine(
      `✅ Properties validation completed: ${visible.length} errors`,
    );
  }
  return errors;
}
